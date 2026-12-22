import { describe, expect, it, vi } from 'vitest';
import { IndexManager } from '../src/core/indexManager';
import { SourceLocation } from '../src/core/types';
import { javascriptAnalyzer, typescriptAnalyzer } from '../src/languages/jsts/jstsAnalyzer';
import { parseJsTsFile, sanitizeJsTsSource } from '../src/languages/jsts/jstsParser';
import { githubAdapter } from '../src/platforms/github/githubAdapter';

describe('sanitizeJsTsSource', () => {
  it('strips comments, strings, template literals, and regex literals while preserving division and line numbers', () => {
    const src = [
      '// class CommentedOut {}',
      '/* multi',
      '   class BlockCommented {} */',
      'const msg = `hello ${"world"} class Fake {}`;',
      'const re = /class FakeRegex {}/g;',
      'const ratio = a / b / c;',
      'export class RealClass {}',
    ].join('\n');

    const sanitized = sanitizeJsTsSource(src);
    expect(sanitized.split('\n')).toHaveLength(src.split('\n').length);
    expect(sanitized).not.toContain('CommentedOut');
    expect(sanitized).not.toContain('BlockCommented');
    expect(sanitized).not.toContain('FakeRegex');
    expect(sanitized).toContain('const ratio = a / b / c;');
    expect(sanitized).toContain('export class RealClass {}');
  });
});

describe('parseJsTsFile', () => {
  it('parses ES imports (single/multi-line, aliases, default, namespace), CommonJS require, classes, interfaces, functions, and fields', () => {
    const code = [
      "import DefaultHelper from './defaultHelper';",
      "import * as utils from './utils';",
      'import {',
      '  formatName,',
      '  UserService as Svc,',
      '  type UserConfig,',
      "} from '../services/userService';",
      "const { parseId } = require('./idParser');",
      '',
      'export interface Identifiable {',
      '  id: string;',
      '  getId(): string;',
      '}',
      '',
      'export type UserId = string;',
      '',
      'export class AdminUser extends DefaultHelper implements Identifiable {',
      '  public readonly role: string = "admin";',
      '',
      '  constructor(private readonly service: Svc, public id: string) {',
      '    super();',
      '  }',
      '',
      '  getId(): string {',
      '    const formatted = formatName(this.id);',
      '    return formatted;',
      '  }',
      '}',
      '',
      'export const createAdmin = (svc: Svc): AdminUser => {',
      '  return new AdminUser(svc, "1");',
      '};',
      '',
      'export function helperFn(cfg: UserConfig): void {}',
    ].join('\n');

    const parsed = parseJsTsFile(code, 'src/models/adminUser.ts');

    expect(parsed.imports.some((i) => i.importedPath === './defaultHelper' && i.isDefault && i.typeName === 'DefaultHelper')).toBe(true);
    expect(parsed.imports.some((i) => i.importedPath === './utils' && i.isNamespace && i.alias === 'utils')).toBe(true);
    expect(parsed.imports.some((i) => i.importedPath === '../services/userService' && i.memberName === 'formatName')).toBe(true);
    expect(parsed.imports.some((i) => i.importedPath === '../services/userService' && i.memberName === 'UserService' && i.alias === 'Svc')).toBe(true);
    expect(parsed.imports.some((i) => i.importedPath === '../services/userService' && i.memberName === 'UserConfig')).toBe(true);
    expect(parsed.imports.some((i) => i.importedPath === './idParser' && i.memberName === 'parseId')).toBe(true);

    const iface = parsed.symbols.find((s) => s.name === 'Identifiable');
    expect(iface).toMatchObject({ kind: 'interface', line: 10 });

    const typeAlias = parsed.symbols.find((s) => s.name === 'UserId');
    expect(typeAlias).toMatchObject({ kind: 'type', line: 15 });

    const adminClass = parsed.symbols.find((s) => s.name === 'AdminUser');
    expect(adminClass).toMatchObject({
      kind: 'class',
      line: 17,
      superTypes: ['DefaultHelper', 'Identifiable'],
    });

    const serviceProp = parsed.symbols.find((s) => s.name === 'service' && s.parentType === 'AdminUser');
    expect(serviceProp).toMatchObject({ kind: 'field', typeName: 'Svc', line: 20 });

    const getIdMethod = parsed.symbols.find((s) => s.name === 'getId' && s.parentType === 'AdminUser');
    expect(getIdMethod).toMatchObject({ kind: 'method', line: 24 });

    const createAdminFn = parsed.symbols.find((s) => s.name === 'createAdmin');
    expect(createAdminFn).toMatchObject({ kind: 'function', line: 30 });

    const helperFn = parsed.symbols.find((s) => s.name === 'helperFn');
    expect(helperFn).toMatchObject({ kind: 'function', line: 34 });
  });
});

describe('TypeScript & JavaScript IndexManager navigation & subtype search', () => {
  const utilsTs = [
    'export const APP_NAME = "CodeHop";',
    '',
    'export function formatUser(name: string): string {',
    '  return name.trim();',
    '}',
  ].join('\n');

  const repoIndexTs = [
    'export class UserRepo {',
    '  constructor(private readonly prefix: string) {}',
    '',
    '  findUser(id: string): string {',
    '    return `${this.prefix}:${id}`;',
    '  }',
    '}',
  ].join('\n');

  const appTs = [
    "import React from 'react';",
    "import * as utils from './utils.js';",
    "import { UserRepo as Repo } from './repo';",
    "import { formatUser } from './utils';",
    '',
    'export class AppController {',
    '  private readonly repo: Repo;',
    '',
    '  constructor() {',
    '    this.repo = new Repo("u");',
    '  }',
    '',
    '  run(id: string): string {',
    '    const raw = this.repo.findUser(id);',
    '    const a = utils.formatUser(raw);',
    '    return formatUser(a);',
    '  }',
    '}',
  ].join('\n');

  const repoFiles: Record<string, string> = {
    'src/app/appController.ts': appTs,
    'src/app/utils.ts': utilsTs,
    'src/app/repo/index.ts': repoIndexTs,
  };

  it('resolves relative TS imports (extensionless, /index.ts, .js->.ts ESM), namespace calls, aliases, and skips npm packages', async () => {
    const fetched: string[] = [];
    const fetcher = vi.fn(async (loc: SourceLocation) => {
      fetched.push(loc.filePath);
      return repoFiles[loc.filePath] ?? null;
    });

    const manager = new IndexManager(
      [typescriptAnalyzer, javascriptAnalyzer],
      [githubAdapter],
      fetcher,
    );

    const loc: SourceLocation = {
      host: 'github',
      owner: 'acme',
      repo: 'web',
      ref: 'main',
      filePath: 'src/app/appController.ts',
    };

    await manager.indexCurrentFile(loc, appTs);

    // Must not fetch external npm packages like `react`
    expect(fetched.some((p) => p.includes('react'))).toBe(false);

    // 1. `new Repo("u")` -> `src/app/repo/index.ts` constructor at line 2
    const newLine = appTs.split('\n')[9];
    const newCtx = typescriptAnalyzer.extractTokenContext(newLine, newLine.indexOf('Repo'), 10)!;
    const newTarget = await manager.resolveTokenNavigation(newCtx);
    expect(newTarget?.location.filePath).toBe('src/app/repo/index.ts');
    expect(newTarget?.location.line).toBe(2);

    // 2. `this.repo.findUser(id)` -> `src/app/repo/index.ts` method at line 4
    const memberLine = appTs.split('\n')[13];
    const memberCtx = typescriptAnalyzer.extractTokenContext(
      memberLine,
      memberLine.indexOf('findUser'),
      14,
    )!;
    const memberTarget = await manager.resolveTokenNavigation(memberCtx);
    expect(memberTarget?.location.filePath).toBe('src/app/repo/index.ts');
    expect(memberTarget?.location.line).toBe(4);

    // 3. `utils.formatUser(raw)` via namespace import (`./utils.js` -> `./utils.ts`) -> line 3
    const nsLine = appTs.split('\n')[14];
    const nsCtx = typescriptAnalyzer.extractTokenContext(nsLine, nsLine.indexOf('formatUser'), 15)!;
    const nsTarget = await manager.resolveTokenNavigation(nsCtx);
    expect(nsTarget?.location.filePath).toBe('src/app/utils.ts');
    expect(nsTarget?.location.line).toBe(3);

    // 4. `formatUser(a)` via named function import -> `src/app/utils.ts` line 3
    const fnLine = appTs.split('\n')[15];
    const fnCtx = typescriptAnalyzer.extractTokenContext(fnLine, fnLine.indexOf('formatUser'), 16)!;
    const fnTarget = await manager.resolveTokenNavigation(fnCtx);
    expect(fnTarget?.location.filePath).toBe('src/app/utils.ts');
    expect(fnTarget?.location.line).toBe(3);

    // 5. Clicking `formatUser` on the import line -> `src/app/utils.ts` line 3
    const impLine = appTs.split('\n')[3];
    const impCtx = typescriptAnalyzer.extractTokenContext(impLine, impLine.indexOf('formatUser'), 4)!;
    const impTarget = await manager.resolveTokenNavigation(impCtx);
    expect(impTarget?.location.filePath).toBe('src/app/utils.ts');
    expect(impTarget?.location.line).toBe(3);
  });

  it('supports plain JavaScript with CommonJS require and ES classes', async () => {
    const mathJs = [
      'function add(a, b) {',
      '  return a + b;',
      '}',
      'module.exports = { add };',
    ].join('\n');

    const mainJs = [
      "const { add } = require('./math');",
      'function compute() {',
      '  return add(1, 2);',
      '}',
    ].join('\n');

    const jsFiles: Record<string, string> = {
      'lib/main.js': mainJs,
      'lib/math.js': mathJs,
    };

    const manager = new IndexManager(
      [typescriptAnalyzer, javascriptAnalyzer],
      [githubAdapter],
      async (loc) => jsFiles[loc.filePath] ?? null,
    );

    await manager.indexCurrentFile(
      { host: 'github', owner: 'acme', repo: 'js', ref: 'main', filePath: 'lib/main.js' },
      mainJs,
    );

    const callLine = mainJs.split('\n')[2];
    const ctx = javascriptAnalyzer.extractTokenContext(callLine, callLine.indexOf('add'), 3)!;
    const target = await manager.resolveTokenNavigation(ctx);
    expect(target?.location.filePath).toBe('lib/math.js');
    expect(target?.location.line).toBe(1);
  });

  it('finds TypeScript subclasses and interface implementations', () => {
    const tsCode = [
      'export interface Adapter {',
      '  connect(): void;',
      '}',
      'export class BaseAdapter implements Adapter {',
      '  connect(): void {}',
      '}',
      'export class GitHubAdapter extends BaseAdapter {}',
      'export interface ExtendedAdapter extends Adapter {}',
    ].join('\n');

    const parsed = parseJsTsFile(tsCode, 'src/adapters.ts');
    const adapterSubs = typescriptAnalyzer.findSubtypesInParsedFile(parsed, 'Adapter');
    expect(adapterSubs.map((r) => `${r.symbol.name}:${r.relation}`)).toEqual([
      'BaseAdapter:implements',
      'ExtendedAdapter:extends',
    ]);

    const baseSubs = typescriptAnalyzer.findSubtypesInParsedFile(parsed, 'BaseAdapter');
    expect(baseSubs.map((r) => `${r.symbol.name}:${r.relation}`)).toEqual([
      'GitHubAdapter:extends',
    ]);
  });
});

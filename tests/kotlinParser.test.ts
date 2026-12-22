import { describe, expect, it, vi } from 'vitest';
import { IndexManager } from '../src/core/indexManager';
import { SourceLocation } from '../src/core/types';
import { javaAnalyzer } from '../src/languages/java/javaAnalyzer';
import { kotlinAnalyzer } from '../src/languages/kotlin/kotlinAnalyzer';
import { parseKotlinFile, sanitizeKotlinSource } from '../src/languages/kotlin/kotlinParser';
import { githubAdapter } from '../src/platforms/github/githubAdapter';

describe('sanitizeKotlinSource', () => {
  it('strips line comments, nested block comments, and raw strings while preserving line numbers', () => {
    const src = [
      '/* outer /* nested */ comment',
      '   still comment */',
      'val s = """',
      'class Fake {}',
      '"""',
      '// class AlsoFake',
      'class Real {}',
    ].join('\n');

    const sanitized = sanitizeKotlinSource(src);
    expect(sanitized.split('\n')).toHaveLength(src.split('\n').length);
    expect(sanitized).not.toContain('Fake');
    expect(sanitized).not.toContain('AlsoFake');
    expect(sanitized).toContain('class Real {}');
  });
});

describe('parseKotlinFile', () => {
  it('extracts package, imports, aliases, classes, interfaces, objects, primary ctor properties, functions, and local variables', () => {
    const code = [
      'package com.acme.service',
      '',
      'import com.acme.model.User',
      'import com.acme.repo.UserRepo as Repo',
      'import kotlin.collections.List',
      '',
      'interface Greeter {',
      '    fun greet(user: User): String',
      '}',
      '',
      'open class BaseService(protected val repo: Repo)',
      '',
      'class UserService(',
      '    private val defaultUser: User,',
      '    repo: Repo,',
      ') : BaseService(repo), Greeter {',
      '    val activeUser: User = defaultUser',
      '',
      '    companion object {',
      '        fun create(repo: Repo): UserService = UserService(User("root"), repo)',
      '    }',
      '',
      '    override fun greet(user: User): String {',
      '        val helper = Helper()',
      '        return helper.format(user)',
      '    }',
      '}',
      '',
      'fun topLevelHelper(u: User): String = u.name',
      'typealias UserList = List<User>',
    ].join('\n');

    const parsed = parseKotlinFile(code, 'src/main/kotlin/com/acme/service/UserService.kt');

    expect(parsed.packageName).toBe('com.acme.service');
    expect(parsed.imports).toHaveLength(3);
    expect(parsed.imports[0]).toMatchObject({ importedPath: 'com.acme.model.User', typeName: 'User', line: 3 });
    expect(parsed.imports[1]).toMatchObject({
      importedPath: 'com.acme.repo.UserRepo',
      typeName: 'UserRepo',
      alias: 'Repo',
      line: 4,
    });

    const greeter = parsed.symbols.find((s) => s.name === 'Greeter');
    expect(greeter).toMatchObject({ kind: 'interface', line: 7 });

    const userService = parsed.symbols.find((s) => s.name === 'UserService');
    expect(userService).toMatchObject({
      kind: 'class',
      line: 13,
      superTypes: ['BaseService', 'Greeter'],
    });

    const defaultUserField = parsed.symbols.find(
      (s) => s.name === 'defaultUser' && s.parentType === 'UserService',
    );
    expect(defaultUserField).toMatchObject({ kind: 'field', typeName: 'User', line: 14 });

    const companionCreate = parsed.symbols.find(
      (s) => s.name === 'create' && s.parentType === 'UserService',
    );
    expect(companionCreate).toMatchObject({ kind: 'method', isStatic: true, line: 20 });

    const greetMethod = parsed.symbols.find(
      (s) => s.name === 'greet' && s.parentType === 'UserService',
    );
    expect(greetMethod).toMatchObject({ kind: 'method', line: 23 });

    const topFn = parsed.symbols.find((s) => s.name === 'topLevelHelper');
    expect(topFn).toMatchObject({ kind: 'function', line: 29 });

    const aliasSym = parsed.symbols.find((s) => s.name === 'UserList');
    expect(aliasSym).toMatchObject({ kind: 'type', line: 30 });

    const localHelper = parsed.variables.find((v) => v.name === 'helper');
    expect(localHelper).toMatchObject({ typeName: 'Helper', line: 24 });
  });
});

describe('Kotlin IndexManager navigation, Java interop, multi-module discovery & subtypes', () => {
  const userKt = [
    'package com.acme.model',
    '',
    'data class User(val name: String) {',
    '    fun displayName(): String = name',
    '}',
  ].join('\n');

  const legacyRepoJava = [
    'package com.acme.repo;',
    '',
    'public class LegacyRepo {',
    '    public String findById(String id) {',
    '        return id;',
    '    }',
    '}',
  ].join('\n');

  const serviceKt = [
    'package com.acme.service',
    '',
    'import com.acme.model.User',
    'import com.acme.repo.LegacyRepo as Repo',
    'import kotlin.text.Regex',
    '',
    'class UserService(private val repo: Repo) {',
    '    fun load(): String {',
    '        val u = User("Alice")',
    '        val n = u.displayName()',
    '        return repo?.findById(n) ?: ""',
    '    }',
    '}',
  ].join('\n');

  const repoFiles: Record<string, string> = {
    'app/src/main/kotlin/com/acme/service/UserService.kt': serviceKt,
    'app/src/main/kotlin/com/acme/model/User.kt': userKt,
    'core/src/main/java/com/acme/repo/LegacyRepo.java': legacyRepoJava,
    'app/build.gradle.kts': 'dependencies {\n    implementation(project(":core"))\n}\n',
  };

  it('resolves Kotlin imports, Kotlin->Java cross-module aliased imports, constructor calls without new, and safe calls', async () => {
    const fetched: string[] = [];
    const fetcher = vi.fn(async (loc: SourceLocation) => {
      fetched.push(loc.filePath);
      return repoFiles[loc.filePath] ?? null;
    });

    const manager = new IndexManager(
      [javaAnalyzer, kotlinAnalyzer],
      [githubAdapter],
      fetcher,
    );

    const loc: SourceLocation = {
      host: 'github',
      owner: 'acme',
      repo: 'demo',
      ref: 'main',
      filePath: 'app/src/main/kotlin/com/acme/service/UserService.kt',
    };

    await manager.indexCurrentFile(loc, serviceKt);

    // Should NOT fetch kotlin stdlib imports
    expect(fetched.some((p) => p.includes('kotlin/text/Regex'))).toBe(false);

    // 1. Clicking `User("Alice")` constructor call without `new` -> User.kt line 3
    const ctorLine = serviceKt.split('\n')[8];
    const ctorCtx = kotlinAnalyzer.extractTokenContext(ctorLine, ctorLine.indexOf('User'), 9)!;
    const ctorTarget = await manager.resolveTokenNavigation(ctorCtx);
    expect(ctorTarget?.location.filePath).toBe('app/src/main/kotlin/com/acme/model/User.kt');
    expect(ctorTarget?.location.line).toBe(3);

    // 2. Clicking `u.displayName()` -> User.kt line 4
    const callLine = serviceKt.split('\n')[9];
    const callCtx = kotlinAnalyzer.extractTokenContext(callLine, callLine.indexOf('displayName'), 10)!;
    const callTarget = await manager.resolveTokenNavigation(callCtx);
    expect(callTarget?.location.filePath).toBe('app/src/main/kotlin/com/acme/model/User.kt');
    expect(callTarget?.location.line).toBe(4);

    // 3. Clicking `repo?.findById(n)` where `repo: Repo` is an aliased Java class in sibling Gradle module `:core`
    const javaCallLine = serviceKt.split('\n')[10];
    const javaCallCtx = kotlinAnalyzer.extractTokenContext(
      javaCallLine,
      javaCallLine.indexOf('findById'),
      11,
    )!;
    const javaCallTarget = await manager.resolveTokenNavigation(javaCallCtx);
    expect(javaCallTarget?.location.filePath).toBe('core/src/main/java/com/acme/repo/LegacyRepo.java');
    expect(javaCallTarget?.location.line).toBe(4);

    // 4. Clicking `Repo` on the aliased import line -> LegacyRepo.java line 3
    const impLine = serviceKt.split('\n')[3];
    const impCtx = kotlinAnalyzer.extractTokenContext(impLine, impLine.indexOf('Repo'), 4)!;
    const impTarget = await manager.resolveTokenNavigation(impCtx);
    expect(impTarget?.location.filePath).toBe('core/src/main/java/com/acme/repo/LegacyRepo.java');
    expect(impTarget?.location.line).toBe(3);
  });

  it('finds Kotlin subclasses and interface implementations', () => {
    const fileCode = [
      'package com.acme.filter',
      '',
      'interface Filter {',
      '    fun accept(): Boolean',
      '}',
      '',
      'open class BaseFilter : Filter {',
      '    override fun accept() = true',
      '}',
      '',
      'class StrictFilter : BaseFilter(), Filter',
      'object NoOpFilter : Filter',
    ].join('\n');

    const parsed = parseKotlinFile(fileCode, 'src/main/kotlin/com/acme/filter/Filter.kt');
    const filterSubs = kotlinAnalyzer.findSubtypesInParsedFile(parsed, 'Filter', 'com.acme.filter');
    expect(filterSubs.map((r) => `${r.symbol.name}:${r.relation}`)).toEqual([
      'BaseFilter:implements',
      'StrictFilter:implements',
      'NoOpFilter:implements',
    ]);

    const baseSubs = kotlinAnalyzer.findSubtypesInParsedFile(parsed, 'BaseFilter', 'com.acme.filter');
    expect(baseSubs.map((r) => `${r.symbol.name}:${r.relation}`)).toEqual([
      'StrictFilter:extends',
    ]);
  });
});

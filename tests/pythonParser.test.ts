import { describe, expect, it } from 'vitest';
import { IndexManager } from '../src/core/indexManager';
import { CodeSearchExecutor, FileFetcher, SourceLocation } from '../src/core/types';
import { pythonAnalyzer } from '../src/languages/python/pythonAnalyzer';
import { parsePythonFile, sanitizePythonSource } from '../src/languages/python/pythonParser';
import { githubAdapter } from '../src/platforms/github/githubAdapter';

describe('PythonParser', () => {
  it('sanitizes comments, strings, f-strings, and triple-quoted docstrings preserving lines', () => {
    const src = [
      '"""',
      'class FakeClass:',
      '    def fake_method(self): pass',
      '"""',
      'import os  # import fake_mod',
      'msg = f"def not_a_func(): {x}"',
      'class RealClass:',
      '    pass',
    ].join('\n');

    const sanitized = sanitizePythonSource(src);
    expect(sanitized.split('\n').length).toBe(src.split('\n').length);
    expect(sanitized).not.toContain('FakeClass');
    expect(sanitized).not.toContain('fake_mod');
    expect(sanitized).not.toContain('not_a_func');
    expect(sanitized).toContain('class RealClass:');
  });

  it('parses imports, classes, Protocols, Enums, methods, __init__, self fields, and variables', () => {
    const src = [
      'from __future__ import annotations',
      'import os',
      'import myapp.utils as u',
      'from . import helpers',
      'from .models import (',
      '    BaseEntity,',
      '    User as AppUser,',
      ')',
      'from ..core.repo import UserRepo',
      '',
      'type UserId = int',
      'DEFAULT_LIMIT = 50',
      '',
      'class Status(Enum):',
      '    ACTIVE = "active"',
      '',
      'class Auditable(Protocol):',
      '    def audit(self) -> None: ...',
      '',
      'class UserService(BaseEntity, Auditable, metaclass=Meta):',
      '    version: int = 1',
      '',
      '    def __init__(self, repo: UserRepo, limit: int = DEFAULT_LIMIT) -> None:',
      '        super().__init__()',
      '        self.repo = repo',
      '        self.cache = CacheStore()',
      '',
      '    @classmethod',
      '    def create_default(cls) -> UserService:',
      '        return cls(UserRepo())',
      '',
      '    async def find_user(self, uid: UserId) -> Optional[AppUser]:',
      '        user: AppUser | None = self.repo.get(uid)',
      '        return user',
      '',
      'def top_helper(svc: UserService) -> None:',
      '    svc.find_user(1)',
    ].join('\n');

    const parsed = parsePythonFile(src, 'src/myapp/services/user_service.py');

    expect(parsed.packageName).toBe('src/myapp/services');

    // Imports
    const uImp = parsed.imports.find((i) => i.alias === 'u');
    expect(uImp?.importedPath).toBe('myapp.utils');
    expect(uImp?.isNamespace).toBe(true);

    const helpersImp = parsed.imports.find((i) => i.memberName === 'helpers');
    expect(helpersImp?.importedPath).toBe('.helpers');
    expect(helpersImp?.packageName).toBe('.src/myapp/services');

    const userImp = parsed.imports.find((i) => i.memberName === 'User');
    expect(userImp?.alias).toBe('AppUser');
    expect(userImp?.line).toBe(5);
    expect(userImp?.endLine).toBe(8);
    expect(userImp?.packageName).toBe('.src/myapp/services/models');

    const repoImp = parsed.imports.find((i) => i.memberName === 'UserRepo');
    expect(repoImp?.packageName).toBe('.src/myapp/core/repo');

    // Symbols
    expect(parsed.symbols.find((s) => s.name === 'UserId' && s.kind === 'type')?.line).toBe(11);
    expect(parsed.symbols.find((s) => s.name === 'DEFAULT_LIMIT' && s.kind === 'field')?.line).toBe(12);
    expect(parsed.symbols.find((s) => s.name === 'Status' && s.kind === 'enum')?.line).toBe(14);
    expect(parsed.symbols.find((s) => s.name === 'Auditable' && s.kind === 'interface')?.line).toBe(17);

    const svcClass = parsed.symbols.find((s) => s.name === 'UserService' && s.kind === 'class');
    expect(svcClass?.line).toBe(20);
    expect(svcClass?.superTypes).toEqual(['BaseEntity', 'Auditable']);

    const initSym = parsed.symbols.find(
      (s) => s.name === '__init__' && s.kind === 'constructor' && s.parentType === 'UserService',
    );
    expect(initSym?.line).toBe(23);
    expect(initSym?.parameters?.map((p) => p.name)).toEqual(['repo', 'limit']);

    const repoField = parsed.symbols.find(
      (s) => s.name === 'repo' && s.kind === 'field' && s.parentType === 'UserService',
    );
    expect(repoField?.typeName).toBe('UserRepo');

    const cacheField = parsed.symbols.find(
      (s) => s.name === 'cache' && s.kind === 'field' && s.parentType === 'UserService',
    );
    expect(cacheField?.typeName).toBe('CacheStore');

    const createDefault = parsed.symbols.find((s) => s.name === 'create_default' && s.kind === 'method');
    expect(createDefault?.isStatic).toBe(true);

    const findUser = parsed.symbols.find((s) => s.name === 'find_user' && s.kind === 'method');
    expect(findUser?.line).toBe(32);
    expect(findUser?.typeName).toBe('AppUser');

    const topHelper = parsed.symbols.find((s) => s.name === 'top_helper' && s.kind === 'function');
    expect(topHelper?.line).toBe(36);

    // Local variable with union type `AppUser | None`
    const userVar = parsed.variables.find((v) => v.name === 'user' && v.line === 33);
    expect(userVar?.typeName).toBe('AppUser');
  });
});

describe('PythonAnalyzer & IndexManager integration', () => {
  const files: Record<string, string> = {
    'src/myapp/models/base.py': [
      'class BaseModel:',
      '    def save(self) -> None:',
      '        pass',
    ].join('\n'),

    'src/myapp/models/user.py': [
      'from .base import BaseModel',
      '',
      'class User(BaseModel):',
      '    def __init__(self, name: str) -> None:',
      '        self.name = name',
      '',
      '    def display_name(self) -> str:',
      '        return self.name',
    ].join('\n'),

    'src/myapp/utils/__init__.py': [
      'def format_label(text: str) -> str:',
      '    return text.upper()',
    ].join('\n'),

    'src/myapp/services/helpers.py': [
      'def normalize_email(raw: str) -> str:',
      '    return raw.strip().lower()',
    ].join('\n'),

    'src/myapp/services/user_service.py': [
      'import os',
      'import requests',
      'import myapp.utils as utils',
      'from . import helpers',
      'from ..models.user import (',
      '    User as AppUser,',
      ')',
      'from ..models.base import BaseModel',
      '',
      'class UserService(BaseModel):',
      '    def __init__(self, current: AppUser) -> None:',
      '        self.current = current',
      '',
      '    def run(self) -> str:',
      '        super().save()',
      '        self.reset()',
      '        u = AppUser("Alice")',
      '        label = utils.format_label(u.display_name())',
      '        mail = helpers.normalize_email(self.current.display_name())',
      '        return label + mail',
      '',
      '    def reset(self) -> None:',
      '        pass',
    ].join('\n'),
  };

  const baseLoc: SourceLocation = {
    host: 'github',
    owner: 'acme',
    repo: 'py-demo',
    ref: 'main',
    filePath: 'src/myapp/services/user_service.py',
  };

  it('resolves imports, self/super calls, module namespaces, aliased classes, and skips stdlib/3rd-party', async () => {
    const fetchedPaths: string[] = [];
    const fetcher: FileFetcher = async (loc) => {
      fetchedPaths.push(loc.filePath);
      return files[loc.filePath] ?? null;
    };

    const manager = new IndexManager([pythonAnalyzer], [githubAdapter], fetcher);
    const content = files[baseLoc.filePath];
    await manager.indexCurrentFile(baseLoc, content);

    // Stdlib (`os`) and third-party (`requests`) must NOT be prefetched
    expect(fetchedPaths.some((p) => p.includes('os.py'))).toBe(false);
    expect(fetchedPaths.some((p) => p.includes('requests'))).toBe(false);

    const resolveAt = async (lineNumber: number, tokenText: string) => {
      const lineText = content.split('\n')[lineNumber - 1];
      const col = lineText.indexOf(tokenText);
      expect(col).toBeGreaterThanOrEqual(0);
      const ctx = pythonAnalyzer.extractTokenContext(lineText, col, lineNumber);
      expect(ctx).not.toBeNull();
      return manager.resolveTokenNavigation(ctx!);
    };

    // Multi-line import continuation line: clicking `User` or `AppUser` on line 6
    const impUser = await resolveAt(6, 'User');
    expect(impUser?.location.filePath).toBe('src/myapp/models/user.py');
    expect(impUser?.location.line).toBe(3);

    // Clicking `helpers` on `from . import helpers` (line 4)
    const impHelpers = await resolveAt(4, 'helpers');
    expect(impHelpers?.location.filePath).toBe('src/myapp/services/helpers.py');

    // `super().save()` on line 15 -> BaseModel.save (line 2 of base.py)
    const superSave = await resolveAt(15, 'save');
    expect(superSave?.location.filePath).toBe('src/myapp/models/base.py');
    expect(superSave?.location.line).toBe(2);

    // `self.reset()` on line 16 -> UserService.reset (line 22 of user_service.py)
    const selfReset = await resolveAt(16, 'reset');
    expect(selfReset?.isSameFile).toBe(true);
    expect(selfReset?.location.line).toBe(22);

    // `AppUser("Alice")` on line 17 -> User.__init__ (line 4 of user.py)
    const ctorCall = await resolveAt(17, 'AppUser');
    expect(ctorCall?.location.filePath).toBe('src/myapp/models/user.py');
    expect(ctorCall?.location.line).toBe(4);

    // `utils.format_label(...)` on line 18 -> myapp/utils/__init__.py line 1
    const nsCall = await resolveAt(18, 'format_label');
    expect(nsCall?.location.filePath).toBe('src/myapp/utils/__init__.py');
    expect(nsCall?.location.line).toBe(1);

    // `u.display_name()` on line 18 -> User.display_name (line 7 of user.py) via inferred local `u = AppUser(...)`
    const inferredMethod = await resolveAt(18, 'display_name');
    expect(inferredMethod?.location.filePath).toBe('src/myapp/models/user.py');
    expect(inferredMethod?.location.line).toBe(7);

    // `helpers.normalize_email(...)` on line 19 -> helpers.py line 1 (from-imported submodule)
    const submodCall = await resolveAt(19, 'normalize_email');
    expect(submodCall?.location.filePath).toBe('src/myapp/services/helpers.py');
    expect(submodCall?.location.line).toBe(1);

    // `self.current.display_name()` on line 19 -> User.display_name via `self.current` field type
    const fieldMethod = await resolveAt(19, 'display_name');
    expect(fieldMethod?.location.filePath).toBe('src/myapp/models/user.py');
    expect(fieldMethod?.location.line).toBe(7);
  });

  it('finds Python subclasses across files and builds GitHub Blackbird class regex query', async () => {
    const baseFileLoc: SourceLocation = {
      ...baseLoc,
      filePath: 'src/myapp/models/base.py',
    };

    const capturedUrls: string[] = [];
    const codeSearcher: CodeSearchExecutor = async (req) => {
      capturedUrls.push(req.url);
      return {
        ok: true,
        status: 200,
        body: JSON.stringify({
          payload: {
            logged_in: true,
            results: [
              { path: 'src/myapp/models/user.py', snippets: [] },
              { path: 'src/myapp/services/user_service.py', snippets: [] },
            ],
          },
        }),
      };
    };

    const fetcher: FileFetcher = async (loc) => files[loc.filePath] ?? null;
    const manager = new IndexManager([pythonAnalyzer], [githubAdapter], fetcher, { codeSearcher });
    await manager.indexCurrentFile(baseFileLoc, files[baseFileLoc.filePath]);

    const parsedBase = manager.getCurrentParsedFile()!;
    const baseSym = parsedBase.symbols.find((s) => s.name === 'BaseModel')!;
    const result = await manager.findSubtypes(baseSym);

    expect(capturedUrls.length).toBe(1);
    expect(decodeURIComponent(capturedUrls[0])).toContain(
      '/\\bclass\\s+[A-Za-z_][A-Za-z0-9_]*\\([^)]*\\bBaseModel\\b/',
    );
    expect(result.subtypes.map((s) => s.name)).toEqual(['User', 'UserService']);
  });
});

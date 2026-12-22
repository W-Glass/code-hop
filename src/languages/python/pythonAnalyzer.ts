import {
  ImportDeclaration,
  LanguageAnalyzer,
  ParsedFile,
  SymbolDefinition,
  TokenContext,
} from '../../core/types';
import { parsePythonFile } from './pythonParser';

const PYTHON_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
  'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
  'match', 'case',
]);

const PYTHON_STDLIB_MODULES = new Set([
  '__future__', 'abc', 'aifc', 'argparse', 'array', 'ast', 'asynchat', 'asyncio',
  'asyncore', 'atexit', 'audioop', 'base64', 'bdb', 'binascii', 'bisect', 'builtins',
  'bz2', 'calendar', 'cgi', 'cgitb', 'chunk', 'cmath', 'cmd', 'code', 'codecs',
  'codeop', 'collections', 'colorsys', 'compileall', 'concurrent', 'configparser',
  'contextlib', 'contextvars', 'copy', 'copyreg', 'cProfile', 'crypt', 'csv',
  'ctypes', 'curses', 'dataclasses', 'datetime', 'dbm', 'decimal', 'difflib', 'dis',
  'distutils', 'doctest', 'email', 'encodings', 'enum', 'errno', 'faulthandler',
  'fcntl', 'filecmp', 'fileinput', 'fnmatch', 'fractions', 'ftplib', 'functools',
  'gc', 'getopt', 'getpass', 'gettext', 'glob', 'graphlib', 'grp', 'gzip', 'hashlib',
  'heapq', 'hmac', 'html', 'http', 'idlelib', 'imaplib', 'imghdr', 'imp', 'importlib',
  'inspect', 'io', 'ipaddress', 'itertools', 'json', 'keyword', 'lib2to3', 'linecache',
  'locale', 'logging', 'lzma', 'mailbox', 'mailcap', 'marshal', 'math', 'mimetypes',
  'mmap', 'modulefinder', 'multiprocessing', 'netrc', 'nis', 'nntplib', 'numbers',
  'operator', 'optparse', 'os', 'ossaudiodev', 'pathlib', 'pdb', 'pickle', 'pickletools',
  'pipes', 'pkgutil', 'platform', 'plistlib', 'poplib', 'posix', 'posixpath', 'pprint',
  'profile', 'pstats', 'pty', 'pwd', 'py_compile', 'pyclbr', 'pydoc', 'queue', 'quopri',
  'random', 're', 'readline', 'reprlib', 'resource', 'rlcompleter', 'runpy', 'sched',
  'secrets', 'select', 'selectors', 'shelve', 'shlex', 'shutil', 'signal', 'site',
  'smtpd', 'smtplib', 'sndhdr', 'socket', 'socketserver', 'spwd', 'sqlite3', 'ssl',
  'stat', 'statistics', 'string', 'stringprep', 'struct', 'subprocess', 'sunau',
  'symtable', 'sys', 'sysconfig', 'syslog', 'tabnanny', 'tarfile', 'telnetlib',
  'tempfile', 'termios', 'test', 'textwrap', 'threading', 'time', 'timeit', 'tkinter',
  'token', 'tokenize', 'tomllib', 'trace', 'traceback', 'tracemalloc', 'tty', 'turtle',
  'turtledemo', 'types', 'typing', 'unicodedata', 'unittest', 'urllib', 'uu', 'uuid',
  'venv', 'warnings', 'wave', 'weakref', 'webbrowser', 'winreg', 'winsound', 'wsgiref',
  'xdrlib', 'xml', 'xmlrpc', 'zipapp', 'zipfile', 'zipimport', 'zlib', 'zoneinfo',
]);

const PYTHON_BUILTIN_TYPES = new Set([
  'int', 'float', 'str', 'bytes', 'bytearray', 'bool', 'complex', 'list', 'dict',
  'set', 'frozenset', 'tuple', 'object', 'type', 'memoryview', 'slice', 'range',
  'Exception', 'BaseException', 'ArithmeticError', 'AssertionError', 'AttributeError',
  'BufferError', 'EOFError', 'ImportError', 'ModuleNotFoundError', 'LookupError',
  'IndexError', 'KeyError', 'MemoryError', 'NameError', 'OSError', 'IOError',
  'FileNotFoundError', 'FileExistsError', 'PermissionError', 'TimeoutError',
  'ReferenceError', 'RuntimeError', 'NotImplementedError', 'RecursionError',
  'StopIteration', 'StopAsyncIteration', 'SyntaxError', 'IndentationError',
  'SystemError', 'TypeError', 'ValueError', 'UnicodeError', 'ZeroDivisionError',
  'Warning', 'DeprecationWarning', 'UserWarning', 'KeyboardInterrupt', 'SystemExit',
  'Any', 'Optional', 'Union', 'List', 'Dict', 'Set', 'FrozenSet', 'Tuple', 'Callable',
  'Iterable', 'Iterator', 'AsyncIterable', 'AsyncIterator', 'Sequence', 'MutableSequence',
  'Mapping', 'MutableMapping', 'Generic', 'TypeVar', 'ParamSpec', 'Protocol', 'Final',
  'ClassVar', 'Annotated', 'Literal', 'NamedTuple', 'TypedDict', 'Self', 'Never',
  'NoReturn', 'TypeAlias', 'Enum', 'IntEnum', 'StrEnum', 'Flag', 'IntFlag', 'ABC',
  'dataclass', 'property', 'staticmethod', 'classmethod', 'abstractmethod',
  'len', 'print', 'enumerate', 'zip', 'map', 'filter', 'sorted', 'reversed',
  'isinstance', 'issubclass', 'hasattr', 'getattr', 'setattr', 'delattr', 'id',
  'hash', 'repr', 'open', 'next', 'iter', 'sum', 'min', 'max', 'abs', 'round',
  'all', 'any', 'chr', 'ord', 'hex', 'oct', 'bin', 'divmod', 'pow', 'format',
  'vars', 'dir', 'globals', 'locals', 'callable', 'compile', 'eval', 'exec', 'input',
]);

function joinRepoPath(root: string, relativePath: string): string {
  const cleanRoot = root.replace(/^\/+|\/+$/g, '');
  const cleanRel = relativePath.replace(/^\/+|\/+$/g, '');
  if (!cleanRoot) return cleanRel;
  if (!cleanRel) return cleanRoot;
  return `${cleanRoot}/${cleanRel}`;
}

function countCallArguments(afterToken: string): number | undefined {
  if (!afterToken.startsWith('(')) {
    return undefined;
  }
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let commas = 0;
  let hasContent = false;

  for (let i = 0; i < afterToken.length; i++) {
    const ch = afterToken[i];
    if (ch === '(') {
      if (parenDepth >= 1) hasContent = true;
      parenDepth++;
    } else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        return hasContent ? commas + 1 : 0;
      }
    } else if (ch === '[') {
      bracketDepth++;
      hasContent = true;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      hasContent = true;
    } else if (ch === '{') {
      braceDepth++;
      hasContent = true;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      hasContent = true;
    } else if (
      ch === ',' &&
      parenDepth === 1 &&
      bracketDepth === 0 &&
      braceDepth === 0
    ) {
      commas++;
    } else if (!/\s/.test(ch) && parenDepth >= 1) {
      hasContent = true;
    }
  }
  return undefined;
}

function extractTopLevelPackage(currentPackageDir?: string): string | null {
  if (!currentPackageDir) return null;
  const clean = currentPackageDir.replace(/^\/+|\/+$/g, '');
  if (!clean) return null;
  // Strip common source root prefixes like `src/`, `packages/foo/src/`, `lib/`, `python/`
  const stripped = clean.replace(/^(?:.*\/)?(?:src|lib|python)\//, '');
  const firstSeg = stripped.split('/')[0];
  if (!firstSeg || firstSeg === 'tests' || firstSeg === 'test') {
    return null;
  }
  return firstSeg;
}

export class PythonAnalyzer implements LanguageAnalyzer {
  readonly id = 'python';
  readonly extensions = ['.py', '.pyi'];

  matchesFile(filePath: string): boolean {
    const lower = filePath.toLowerCase();
    return this.extensions.some((ext) => lower.endsWith(ext));
  }

  parseFile(content: string, filePath: string): ParsedFile {
    return parsePythonFile(content, filePath);
  }

  inferSourceRoot(filePath: string): string {
    const cleanPath = filePath.replace(/^\/+/, '');
    const srcLayoutMatch = cleanPath.match(/^((?:.*\/)?(?:src|lib|python))\//);
    if (srcLayoutMatch) {
      return srcLayoutMatch[1];
    }
    return '';
  }

  resolveImportCandidatePaths(imp: ImportDeclaration, sourceRoot: string): string[] {
    const candidates: string[] = [];
    const seen = new Set<string>();
    const add = (p: string) => {
      const clean = p.replace(/^\/+/, '');
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        candidates.push(clean);
      }
    };

    const isRelative = imp.importedPath.startsWith('.');

    if (isRelative) {
      // `imp.packageName` stores `.` + repo-relative resolved module path
      const basePath = imp.packageName.startsWith('.')
        ? imp.packageName.slice(1).replace(/^\/+|\/+$/g, '')
        : '';

      const strippedImport = imp.importedPath.replace(/^\.+/, '');
      const isBareRelative = Boolean(imp.memberName && strippedImport === imp.memberName);

      if (isBareRelative && imp.memberName) {
        // e.g. `from . import utils` -> `<dir>/utils.py`, `<dir>/utils/__init__.py`, `<dir>/__init__.py`
        add(joinRepoPath(basePath, `${imp.memberName}.py`));
        add(joinRepoPath(basePath, `${imp.memberName}/__init__.py`));
        if (basePath) {
          add(`${basePath}/__init__.py`);
        }
      } else {
        // e.g. `from .models import User` or `from ..core import helpers`
        if (basePath) {
          add(`${basePath}.py`);
        }
        if (imp.memberName && imp.memberName !== '*' && !/^[A-Z]/.test(imp.memberName)) {
          add(joinRepoPath(basePath, `${imp.memberName}.py`));
          add(joinRepoPath(basePath, `${imp.memberName}/__init__.py`));
        }
        if (basePath) {
          add(`${basePath}/__init__.py`);
        }
      }

      return candidates;
    }

    // Absolute import
    const candidateRoots: string[] = [sourceRoot];
    if (sourceRoot) {
      candidateRoots.push('');
    } else {
      candidateRoots.push('src');
    }

    if (imp.isNamespace) {
      const modPath = imp.importedPath.replace(/\./g, '/');
      for (const root of candidateRoots) {
        add(joinRepoPath(root, `${modPath}.py`));
        add(joinRepoPath(root, `${modPath}/__init__.py`));
      }
      return candidates;
    }

    const modPath = imp.packageName.replace(/\./g, '/');
    for (const root of candidateRoots) {
      if (modPath) {
        add(joinRepoPath(root, `${modPath}.py`));
      }
      if (imp.memberName && imp.memberName !== '*' && !/^[A-Z]/.test(imp.memberName)) {
        add(joinRepoPath(root, `${modPath}/${imp.memberName}.py`));
        add(joinRepoPath(root, `${modPath}/${imp.memberName}/__init__.py`));
      }
      if (modPath) {
        add(joinRepoPath(root, `${modPath}/__init__.py`));
      }
    }

    return candidates;
  }

  resolveSamePackagePath(_typeName: string, _currentFilePath: string): string {
    // Python requires explicit imports to reference symbols from sibling modules
    return '';
  }

  isExternalStandardImport(imp: ImportDeclaration): boolean {
    if (imp.importedPath.startsWith('.')) {
      return false;
    }
    const topModule = imp.importedPath.split('.')[0];
    return PYTHON_STDLIB_MODULES.has(topModule);
  }

  isLikelyProjectImport(imp: ImportDeclaration, currentPackage?: string): boolean {
    if (imp.importedPath.startsWith('.')) {
      return true;
    }
    if (this.isExternalStandardImport(imp)) {
      return false;
    }
    const currentTopPkg = extractTopLevelPackage(currentPackage);
    if (!currentTopPkg) {
      return false;
    }
    const importTopPkg = imp.importedPath.split('.')[0];
    return importTopPkg === currentTopPkg;
  }

  isBuiltinType(typeName: string): boolean {
    return PYTHON_BUILTIN_TYPES.has(typeName);
  }

  buildSubtypeSearchQueries(symbol: SymbolDefinition): string[] {
    if (symbol.kind !== 'class' && symbol.kind !== 'interface' && symbol.kind !== 'enum') {
      return [];
    }
    return [`(${symbol.name})`];
  }

  findSubtypesInParsedFile(
    parsedFile: ParsedFile,
    targetTypeName: string,
  ): Array<{ symbol: SymbolDefinition; relation: 'extends' | 'implements' }> {
    const results: Array<{ symbol: SymbolDefinition; relation: 'extends' | 'implements' }> = [];

    // Collect local aliases for `targetTypeName` (e.g. `from .base import Base as BaseAlias`)
    const targetNames = new Set<string>([targetTypeName]);
    for (const imp of parsedFile.imports) {
      if (imp.alias && (imp.memberName === targetTypeName || imp.typeName === targetTypeName)) {
        targetNames.add(imp.alias);
      }
    }

    for (const sym of parsedFile.symbols) {
      if (
        (sym.kind !== 'class' && sym.kind !== 'interface' && sym.kind !== 'enum') ||
        !sym.superTypes ||
        sym.superTypes.length === 0
      ) {
        continue;
      }

      const matches = sym.superTypes.some((st) => {
        const simple = st.includes('.') ? st.split('.').pop()! : st;
        return targetNames.has(simple);
      });
      if (!matches) continue;

      const relation: 'extends' | 'implements' =
        sym.kind === 'interface' ? 'implements' : 'extends';
      results.push({ symbol: sym, relation });
    }

    return results;
  }

  extractTokenContext(lineText: string, column: number, lineNumber: number): TokenContext | null {
    if (!lineText || column < 0 || column >= lineText.length) {
      return null;
    }

    const isIdentChar = (ch: string) => /[A-Za-z0-9_]/.test(ch);

    let pos = column;
    if (!isIdentChar(lineText[pos])) {
      if (pos > 0 && isIdentChar(lineText[pos - 1])) {
        pos--;
      } else {
        return null;
      }
    }

    let start = pos;
    while (start > 0 && isIdentChar(lineText[start - 1])) {
      start--;
    }
    let end = pos;
    while (end < lineText.length && isIdentChar(lineText[end])) {
      end++;
    }

    const token = lineText.slice(start, end);
    if (!token || /^\d/.test(token)) {
      return null;
    }

    const trimmedLine = lineText.trimStart();
    const isImportLine = /^import\s+/.test(trimmedLine) || /^from\s+/.test(trimmedLine);

    if (isImportLine) {
      if (token === 'import' || token === 'from' || token === 'as') {
        return null;
      }
      return {
        token,
        line: lineNumber,
        column: start,
        lineText,
        isMethodCall: false,
        isImportLine: true,
        isPackageLine: false,
      };
    }

    if (PYTHON_KEYWORDS.has(token) && token !== 'super') {
      return null;
    }

    if (token === 'self' || token === 'cls') {
      return null;
    }

    const afterToken = lineText.slice(end).trimStart();
    const isMethodCall = afterToken.startsWith('(');
    const argCount = isMethodCall ? countCallArguments(afterToken) : undefined;

    const beforeToken = lineText.slice(0, start).trimEnd();
    let qualifier: string | undefined;
    let isDotAccess = false;

    if (beforeToken.endsWith('.')) {
      isDotAccess = true;
      const beforeAccess = beforeToken.slice(0, -1).trimEnd();

      // `super().method()` or `super(Child, self).method()`
      if (/\bsuper\s*\([^()]*\)$/.test(beforeAccess)) {
        qualifier = 'super';
      } else {
        const qualMatch = beforeAccess.match(/([A-Za-z_][A-Za-z0-9_.]*)$/);
        if (qualMatch) {
          const fullChain = qualMatch[1];
          const segments = fullChain.split('.');
          const lastSeg = segments[segments.length - 1];
          const prevSeg = segments.length >= 2 ? segments[segments.length - 2] : undefined;

          if (segments.length >= 2 && segments.every((s) => /^[A-Z]/.test(s))) {
            qualifier = fullChain;
          } else if ((prevSeg === 'self' || prevSeg === 'cls') && lastSeg !== 'self' && lastSeg !== 'cls') {
            qualifier = lastSeg;
          } else {
            qualifier = lastSeg;
          }
        }
      }
    }

    return {
      token,
      line: lineNumber,
      column: start,
      lineText,
      qualifier,
      argCount,
      isDotAccess,
      isMethodCall,
      isImportLine: false,
      isPackageLine: false,
    };
  }
}

export const pythonAnalyzer = new PythonAnalyzer();

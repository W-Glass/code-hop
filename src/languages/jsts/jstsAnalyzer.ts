import {
  ImportDeclaration,
  LanguageAnalyzer,
  ParsedFile,
  SymbolDefinition,
  TokenContext,
} from '../../core/types';
import { parseJsTsFile, sanitizeJsTsSource } from './jstsParser';

const JSTS_KEYWORDS = new Set([
  'abstract', 'any', 'as', 'asserts', 'async', 'await', 'bigint', 'boolean',
  'break', 'case', 'catch', 'class', 'const', 'constructor', 'continue',
  'debugger', 'declare', 'default', 'delete', 'do', 'else', 'enum', 'export',
  'extends', 'false', 'finally', 'for', 'from', 'function', 'get', 'if',
  'implements', 'import', 'in', 'infer', 'instanceof', 'interface', 'is',
  'keyof', 'let', 'module', 'namespace', 'never', 'new', 'null', 'number',
  'object', 'of', 'override', 'package', 'private', 'protected', 'public',
  'readonly', 'require', 'return', 'satisfies', 'set', 'static', 'string',
  'super', 'switch', 'symbol', 'this', 'throw', 'true', 'try', 'type',
  'typeof', 'undefined', 'unique', 'unknown', 'var', 'void', 'while', 'with',
  'yield',
]);

const JSTS_BUILTIN_TYPES = new Set([
  'Object', 'Function', 'Boolean', 'Symbol', 'Error', 'EvalError', 'RangeError',
  'ReferenceError', 'SyntaxError', 'TypeError', 'URIError', 'AggregateError',
  'Number', 'BigInt', 'Math', 'Date', 'String', 'RegExp', 'Array', 'Int8Array',
  'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array',
  'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView',
  'JSON', 'Promise', 'Proxy', 'Reflect', 'Intl', 'URL', 'URLSearchParams',
  'Partial', 'Required', 'Readonly', 'Record', 'Pick', 'Omit', 'Exclude', 'Extract',
  'NonNullable', 'Parameters', 'ConstructorParameters', 'ReturnType', 'InstanceType',
  'Awaited', 'Uppercase', 'Lowercase', 'Capitalize', 'Uncapitalize',
  'Document', 'Window', 'HTMLElement', 'Element', 'Node', 'Text', 'Event',
  'EventTarget', 'MouseEvent', 'KeyboardEvent', 'DOMRect', 'MutationObserver',
  'Response', 'Request', 'Headers', 'AbortController', 'AbortSignal', 'FormData',
  'Blob', 'File', 'ReadableStream', 'WritableStream', 'console', 'process', 'Buffer',
]);

const KNOWN_JSTS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function normalizePosixPath(path: string): string {
  const parts = path.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length > 0) {
        resolved.pop();
      }
    } else {
      resolved.push(part);
    }
  }
  return resolved.join('/');
}

function resolveRelativePath(baseDir: string, specifier: string): string {
  const cleanBase = baseDir.replace(/^\/+|\/+$/g, '');
  const combined = cleanBase ? `${cleanBase}/${specifier}` : specifier;
  return normalizePosixPath(combined);
}

function countCallArguments(afterToken: string): number | undefined {
  if (!afterToken.startsWith('(')) {
    return undefined;
  }
  let parenDepth = 0;
  let angleDepth = 0;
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
    } else if (ch === '<') {
      angleDepth++;
      hasContent = true;
    } else if (ch === '>') {
      angleDepth = Math.max(0, angleDepth - 1);
      hasContent = true;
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
      angleDepth === 0 &&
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

export class JsTsAnalyzer implements LanguageAnalyzer {
  readonly id: string;
  readonly extensions: string[];
  private readonly probeExtensions: string[];

  constructor(id: 'typescript' | 'javascript', extensions: string[], probeExtensions: string[]) {
    this.id = id;
    this.extensions = extensions;
    this.probeExtensions = probeExtensions;
  }

  matchesFile(filePath: string): boolean {
    const lower = filePath.toLowerCase();
    return this.extensions.some((ext) => lower.endsWith(ext));
  }

  parseFile(content: string, filePath: string): ParsedFile {
    return parseJsTsFile(content, filePath);
  }

  /**
   * For JS/TS, relative imports are resolved relative to the current file's directory.
   */
  inferSourceRoot(filePath: string): string {
    const cleanPath = filePath.replace(/^\/+/, '');
    const lastSlash = cleanPath.lastIndexOf('/');
    return lastSlash === -1 ? '' : cleanPath.slice(0, lastSlash);
  }

  resolveImportCandidatePaths(imp: ImportDeclaration, sourceRoot: string): string[] {
    const specifier = imp.importedPath.trim();
    if (!specifier || this.isExternalStandardImport(imp)) {
      return [];
    }

    const candidates: string[] = [];
    const addCandidate = (p: string) => {
      const normalized = normalizePosixPath(p);
      if (normalized && !candidates.includes(normalized)) {
        candidates.push(normalized);
      }
    };

    const addCandidatesForBase = (basePath: string) => {
      const lower = basePath.toLowerCase();
      const matchedExt = KNOWN_JSTS_EXTENSIONS.find((ext) => lower.endsWith(ext));

      if (matchedExt) {
        // TypeScript ESM convention: `import { foo } from './foo.js'` -> try `./foo.ts` / `.tsx` first
        if (this.id === 'typescript' && (matchedExt === '.js' || matchedExt === '.mjs' || matchedExt === '.cjs')) {
          const stem = basePath.slice(0, -matchedExt.length);
          const tsEquiv = matchedExt === '.mjs' ? '.mts' : matchedExt === '.cjs' ? '.cts' : '.ts';
          addCandidate(`${stem}${tsEquiv}`);
          if (matchedExt === '.js') {
            addCandidate(`${stem}.tsx`);
          }
        }
        addCandidate(basePath);
        return;
      }

      // Extensionless specifier: try direct file extensions, then `/index.<ext>`
      for (const ext of this.probeExtensions) {
        addCandidate(`${basePath}${ext}`);
      }
      for (const ext of this.probeExtensions) {
        addCandidate(`${basePath}/index${ext}`);
      }
    };

    if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
      addCandidatesForBase(resolveRelativePath(sourceRoot, specifier));
    } else if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
      const stripped = specifier.slice(2);
      addCandidatesForBase(`src/${stripped}`);
      addCandidatesForBase(stripped);
    }

    return candidates;
  }

  /**
   * JS/TS does not have implicit same-directory visibility without imports.
   */
  resolveSamePackagePath(): string {
    return '';
  }

  isExternalStandardImport(imp: ImportDeclaration): boolean {
    const specifier = imp.importedPath.trim();
    if (!specifier) return true;
    if (
      specifier.startsWith('./') ||
      specifier.startsWith('../') ||
      specifier === '.' ||
      specifier === '..' ||
      specifier.startsWith('@/') ||
      specifier.startsWith('~/')
    ) {
      return false;
    }
    return true;
  }

  isLikelyProjectImport(imp: ImportDeclaration): boolean {
    return !this.isExternalStandardImport(imp);
  }

  isBuiltinType(typeName: string): boolean {
    return JSTS_BUILTIN_TYPES.has(typeName);
  }

  buildSubtypeSearchQueries(symbol: SymbolDefinition): string[] {
    if (symbol.kind === 'class') {
      return [`extends ${symbol.name}`];
    }
    if (symbol.kind === 'interface') {
      return [`implements ${symbol.name}`, `extends ${symbol.name}`];
    }
    return [];
  }

  findSubtypesInParsedFile(
    parsedFile: ParsedFile,
    targetTypeName: string,
  ): Array<{ symbol: SymbolDefinition; relation: 'extends' | 'implements' }> {
    const results: Array<{ symbol: SymbolDefinition; relation: 'extends' | 'implements' }> = [];
    if (!targetTypeName) {
      return results;
    }

    const escapedTarget = targetTypeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const implementsPattern = new RegExp(`\\bimplements\\b[^{]*\\b${escapedTarget}\\b`);

    for (const sym of parsedFile.symbols) {
      if (sym.kind !== 'class' && sym.kind !== 'interface') {
        continue;
      }
      if (!sym.superTypes || !sym.superTypes.includes(targetTypeName)) {
        continue;
      }

      let relation: 'extends' | 'implements' = 'extends';
      if (sym.kind === 'class') {
        const startIdx = Math.max(0, sym.line - 1);
        const endIdx = Math.min(parsedFile.lines.length, sym.line + 5);
        const headerSlice = sanitizeJsTsSource(parsedFile.lines.slice(startIdx, endIdx).join('\n'));
        const braceIdx = headerSlice.indexOf('{');
        const headerText = braceIdx !== -1 ? headerSlice.slice(0, braceIdx) : headerSlice;
        if (implementsPattern.test(headerText)) {
          relation = 'implements';
        }
      }

      results.push({ symbol: sym, relation });
    }

    return results;
  }

  extractTokenContext(lineText: string, column: number, lineNumber: number): TokenContext | null {
    if (!lineText || column < 0 || column >= lineText.length) {
      return null;
    }

    const isIdentChar = (ch: string) => /[A-Za-z0-9_$]/.test(ch);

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
    const isImportLine =
      /^import\b/.test(trimmedLine) ||
      /\bfrom\s+['"][^'"]+['"]/.test(trimmedLine) ||
      /\brequire\s*\(\s*['"][^'"]+['"]\s*\)/.test(trimmedLine);

    if (isImportLine) {
      if (
        token === 'import' ||
        token === 'export' ||
        token === 'from' ||
        token === 'as' ||
        token === 'type' ||
        token === 'require' ||
        token === 'const' ||
        token === 'let' ||
        token === 'var'
      ) {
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

    if (JSTS_KEYWORDS.has(token) && token !== 'super' && token !== 'this') {
      return null;
    }

    const afterToken = lineText.slice(end).trimStart();
    // Handle generic call `foo<T>(...)`
    let afterForCall = afterToken;
    if (afterForCall.startsWith('<')) {
      const genericEnd = afterForCall.indexOf('>');
      if (genericEnd !== -1) {
        const rest = afterForCall.slice(genericEnd + 1).trimStart();
        if (rest.startsWith('(')) {
          afterForCall = rest;
        }
      }
    }
    const isMethodCall = afterForCall.startsWith('(');
    const argCount = isMethodCall ? countCallArguments(afterForCall) : undefined;

    if (token === 'this' && !isMethodCall) {
      return null;
    }

    const beforeToken = lineText.slice(0, start).trimEnd();
    let qualifier: string | undefined;
    let isDotAccess = false;

    // Handle `.`, `?.`, `!.` member access
    const accessMatch = beforeToken.match(/(?:\?\.|!\.|\.)$/);
    if (accessMatch) {
      isDotAccess = true;
      const beforeAccess = beforeToken.slice(0, beforeToken.length - accessMatch[0].length).trimEnd();

      // TypeScript cast: `(expr as TargetType).member`
      const castMatch = beforeAccess.match(/\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*<[^<>]*>)?\s*\)$/);
      if (castMatch) {
        qualifier = castMatch[1];
      } else {
        const qualMatch = beforeAccess.match(/([A-Za-z_$][A-Za-z0-9_$.]*)$/);
        if (qualMatch) {
          const fullChain = qualMatch[1];
          const segments = fullChain.split('.');
          const lastSeg = segments[segments.length - 1];
          const prevSeg = segments.length >= 2 ? segments[segments.length - 2] : undefined;

          if (segments.length >= 2 && segments.every((s) => /^[A-Z]/.test(s))) {
            qualifier = fullChain;
          } else if (prevSeg === 'this' && lastSeg !== 'this') {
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

export const typescriptAnalyzer = new JsTsAnalyzer(
  'typescript',
  ['.ts', '.tsx', '.mts', '.cts'],
  ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs'],
);

export const javascriptAnalyzer = new JsTsAnalyzer(
  'javascript',
  ['.js', '.jsx', '.mjs', '.cjs'],
  ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'],
);

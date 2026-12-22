import {
  ImportDeclaration,
  LanguageAnalyzer,
  ParsedFile,
  SymbolDefinition,
  TokenContext,
} from '../../core/types';
import { discoverJavaAdditionalSourceRoots } from '../java/javaModuleDiscovery';
import { parseKotlinFile, sanitizeKotlinSource } from './kotlinParser';

const KOTLIN_KEYWORDS = new Set([
  'as', 'break', 'class', 'continue', 'do', 'else', 'false', 'for', 'fun',
  'if', 'in', 'interface', 'is', 'null', 'object', 'package', 'return',
  'super', 'this', 'throw', 'true', 'try', 'typealias', 'typeof', 'val',
  'var', 'when', 'while', 'by', 'catch', 'constructor', 'delegate', 'dynamic',
  'field', 'file', 'finally', 'get', 'import', 'init', 'param', 'property',
  'receiver', 'set', 'setparam', 'value', 'where', 'abstract', 'actual',
  'annotation', 'companion', 'const', 'crossinline', 'data', 'enum', 'expect',
  'external', 'final', 'infix', 'inline', 'inner', 'internal', 'lateinit',
  'noinline', 'open', 'operator', 'out', 'override', 'private', 'protected',
  'public', 'reified', 'sealed', 'suspend', 'tailrec', 'vararg',
]);

const EXTERNAL_STD_PREFIXES = [
  'kotlin.',
  'kotlinx.',
  'java.',
  'javax.',
  'jdk.',
  'sun.',
  'com.sun.',
  'org.w3c.dom',
  'org.xml.sax',
  'android.',
  'androidx.',
];

const REVERSE_DOMAIN_TLDS = new Set([
  'com', 'org', 'net', 'io', 'edu', 'gov', 'dev', 'app',
  'co', 'uk', 'de', 'fr', 'jp', 'cn', 'au', 'ca', 'me', 'info', 'biz',
]);

const KOTLIN_BUILTIN_TYPES = new Set([
  'Any', 'Unit', 'Nothing', 'String', 'CharSequence', 'StringBuilder',
  'Boolean', 'Byte', 'Short', 'Int', 'Long', 'Float', 'Double', 'Char', 'Number',
  'UByte', 'UShort', 'UInt', 'ULong',
  'Array', 'ByteArray', 'ShortArray', 'IntArray', 'LongArray', 'FloatArray', 'DoubleArray', 'BooleanArray', 'CharArray',
  'Iterable', 'MutableIterable', 'Collection', 'MutableCollection',
  'List', 'MutableList', 'Set', 'MutableSet', 'Map', 'MutableMap', 'Sequence',
  'Pair', 'Triple', 'Result', 'Lazy', 'Comparable', 'Enum', 'Annotation', 'Regex', 'MatchResult',
  'Throwable', 'Exception', 'RuntimeException', 'Error', 'AssertionError',
  'IllegalArgumentException', 'IllegalStateException', 'NullPointerException',
  'UnsupportedOperationException', 'IndexOutOfBoundsException', 'NoSuchElementException',
  'NumberFormatException', 'ClassCastException', 'Deprecated', 'Suppress', 'JvmStatic',
  'JvmOverloads', 'JvmField', 'JvmName', 'Throws', 'OptIn', 'RequiresOptIn',
]);

const KOTLIN_SOURCE_ROOT_SUFFIXES = [
  'src/main/kotlin',
  'src/main/java',
  'src/commonMain/kotlin',
  'src/jvmMain/kotlin',
];

function joinRepoPath(root: string, relativePath: string): string {
  const cleanRoot = root.replace(/^\/+|\/+$/g, '');
  const cleanRel = relativePath.replace(/^\/+|\/+$/g, '');
  return cleanRoot ? `${cleanRoot}/${cleanRel}` : cleanRel;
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

export class KotlinAnalyzer implements LanguageAnalyzer {
  readonly id = 'kotlin';
  readonly extensions = ['.kt', '.kts'];

  matchesFile(filePath: string): boolean {
    const lower = filePath.toLowerCase();
    return this.extensions.some((ext) => lower.endsWith(ext));
  }

  parseFile(content: string, filePath: string): ParsedFile {
    return parseKotlinFile(content, filePath);
  }

  inferSourceRoot(filePath: string, packageName?: string): string {
    const cleanPath = filePath.replace(/^\/+/, '');
    const lastSlash = cleanPath.lastIndexOf('/');
    const dir = lastSlash === -1 ? '' : cleanPath.slice(0, lastSlash);

    if (packageName) {
      const pkgPath = packageName.replace(/\./g, '/');
      if (dir === pkgPath) {
        return '';
      }
      if (dir.endsWith(`/${pkgPath}`)) {
        return dir.slice(0, dir.length - pkgPath.length - 1);
      }
    }

    // Fallback: detect standard Gradle/Maven Kotlin/Java source roots
    const stdRootMatch = cleanPath.match(
      /^(.*?\/?src\/(?:main|test|commonMain|commonTest|jvmMain|jvmTest)\/(?:kotlin|java))\//,
    );
    if (stdRootMatch) {
      return stdRootMatch[1];
    }

    return dir;
  }

  resolveImportCandidatePaths(imp: ImportDeclaration, sourceRoot: string): string[] {
    if (imp.isWildcard) {
      return [];
    }

    const candidates: string[] = [];
    const addCandidate = (p: string) => {
      if (p && !candidates.includes(p)) {
        candidates.push(p);
      }
    };

    const rawPath = imp.importedPath.replace(/\./g, '/');
    addCandidate(joinRepoPath(sourceRoot, `${rawPath}.kt`));

    // Also probe `.java` in the same or sibling `src/main/java` root for Kotlin<->Java interop
    addCandidate(joinRepoPath(sourceRoot, `${rawPath}.java`));
    if (sourceRoot.endsWith('/kotlin')) {
      const javaSiblingRoot = `${sourceRoot.slice(0, -'/kotlin'.length)}/java`;
      addCandidate(joinRepoPath(javaSiblingRoot, `${rawPath}.java`));
    }

    // Nested class or companion/member import: `com.example.Outer.Inner` -> `Outer.kt` / `Outer.java`
    const segments = imp.importedPath.split('.');
    if (segments.length >= 2) {
      const parentSegment = segments[segments.length - 2];
      if (/^[A-Z]/.test(parentSegment)) {
        const outerPath = segments.slice(0, -1).join('/');
        addCandidate(joinRepoPath(sourceRoot, `${outerPath}.kt`));
        addCandidate(joinRepoPath(sourceRoot, `${outerPath}.java`));
      }
    }

    return candidates;
  }

  resolveSamePackagePath(typeName: string, currentFilePath: string): string {
    const cleanPath = currentFilePath.replace(/^\/+/, '');
    const lastSlash = cleanPath.lastIndexOf('/');
    const dir = lastSlash === -1 ? '' : cleanPath.slice(0, lastSlash);
    return joinRepoPath(dir, `${typeName}.kt`);
  }

  isExternalStandardImport(imp: ImportDeclaration, _currentPackage?: string): boolean {
    return EXTERNAL_STD_PREFIXES.some((prefix) => imp.importedPath.startsWith(prefix));
  }

  isLikelyProjectImport(imp: ImportDeclaration, currentPackage?: string): boolean {
    if (this.isExternalStandardImport(imp, currentPackage)) {
      return false;
    }
    if (!currentPackage) {
      return true;
    }
    const currentParts = currentPackage.split('.').filter(Boolean);
    const importParts = (imp.packageName || imp.importedPath).split('.').filter(Boolean);
    if (currentParts.length === 0 || importParts.length === 0) {
      return true;
    }
    if (currentParts[0] !== importParts[0]) {
      return false;
    }
    if (REVERSE_DOMAIN_TLDS.has(currentParts[0]) && currentParts.length >= 2 && importParts.length >= 2) {
      return currentParts[1] === importParts[1];
    }
    return true;
  }

  isBuiltinType(typeName: string): boolean {
    return KOTLIN_BUILTIN_TYPES.has(typeName);
  }

  discoverAdditionalSourceRoots(
    sourceRoot: string,
    fetchFile: (repoFilePath: string) => Promise<string | null>,
  ): Promise<string[]> {
    return discoverJavaAdditionalSourceRoots(sourceRoot, fetchFile, KOTLIN_SOURCE_ROOT_SUFFIXES);
  }

  buildSubtypeSearchQueries(symbol: SymbolDefinition): string[] {
    if (symbol.kind === 'class' || symbol.kind === 'interface') {
      return [`: ${symbol.name}`];
    }
    return [];
  }

  findSubtypesInParsedFile(
    parsedFile: ParsedFile,
    targetTypeName: string,
    targetPackage?: string,
  ): Array<{ symbol: SymbolDefinition; relation: 'extends' | 'implements' }> {
    const results: Array<{ symbol: SymbolDefinition; relation: 'extends' | 'implements' }> = [];
    if (!targetTypeName) {
      return results;
    }

    if (targetPackage && parsedFile.packageName && parsedFile.packageName !== targetPackage) {
      const conflictingImport = parsedFile.imports.find(
        (imp) =>
          !imp.isStatic &&
          !imp.isWildcard &&
          (imp.alias ?? imp.typeName) === targetTypeName &&
          imp.packageName &&
          imp.packageName !== targetPackage &&
          !imp.packageName.startsWith(`${targetPackage}.`),
      );
      if (conflictingImport) {
        return results;
      }
    }

    const escapedTarget = targetTypeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const ctorCallSuperPattern = new RegExp(`\\b${escapedTarget}(?:<[^<>]*>)?\\s*\\(`);

    for (const sym of parsedFile.symbols) {
      if (
        sym.kind !== 'class' &&
        sym.kind !== 'interface' &&
        sym.kind !== 'object' &&
        sym.kind !== 'enum'
      ) {
        continue;
      }
      if (!sym.superTypes || !sym.superTypes.includes(targetTypeName)) {
        continue;
      }

      // In Kotlin, superclass inheritance invokes a constructor `SuperClass(...)`,
      // whereas implementing an interface has no `(...)` (unless target is an interface extending another interface).
      let relation: 'extends' | 'implements' = 'implements';
      if (sym.kind === 'interface') {
        relation = 'extends';
      } else {
        const startIdx = Math.max(0, sym.line - 1);
        const endIdx = Math.min(parsedFile.lines.length, sym.line + 5);
        const headerSlice = sanitizeKotlinSource(parsedFile.lines.slice(startIdx, endIdx).join('\n'));
        const braceIdx = headerSlice.indexOf('{');
        const headerText = braceIdx !== -1 ? headerSlice.slice(0, braceIdx) : headerSlice;
        const colonIdx = headerText.indexOf(':');
        const superClause = colonIdx !== -1 ? headerText.slice(colonIdx + 1) : headerText;
        if (ctorCallSuperPattern.test(superClause)) {
          relation = 'extends';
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
    const isImportLine = /^import\s+/.test(trimmedLine);
    const isPackageLine = /^package\s+/.test(trimmedLine);

    if (isPackageLine) {
      return {
        token,
        line: lineNumber,
        column: start,
        lineText,
        isMethodCall: false,
        isImportLine: false,
        isPackageLine: true,
      };
    }

    if (isImportLine) {
      if (token === 'import' || token === 'as') {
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

    if (KOTLIN_KEYWORDS.has(token) && token !== 'super' && token !== 'this') {
      return null;
    }

    const afterToken = lineText.slice(end).trimStart();
    const isMethodCall = afterToken.startsWith('(');
    const argCount = isMethodCall ? countCallArguments(afterToken) : undefined;

    if (token === 'this' && !isMethodCall) {
      return null;
    }

    const beforeToken = lineText.slice(0, start).trimEnd();
    let qualifier: string | undefined;
    let isDotAccess = false;

    // Handle `.`, `?.`, `!!.` and `::` member access
    const accessMatch = beforeToken.match(/(?:\?\.|!!\.|\.|::)$/);
    if (accessMatch) {
      isDotAccess = true;
      const beforeAccess = beforeToken.slice(0, beforeToken.length - accessMatch[0].length).trimEnd();

      // Cast expression: `(expr as TargetType).member`
      const castMatch = beforeAccess.match(/\bas\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*<[^<>]*>)?\??\s*\)$/);
      if (castMatch) {
        qualifier = castMatch[1];
      } else {
        const qualMatch = beforeAccess.match(/([A-Za-z_][A-Za-z0-9_.]*)$/);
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

export const kotlinAnalyzer = new KotlinAnalyzer();

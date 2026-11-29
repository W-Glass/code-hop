import {
  ImportDeclaration,
  LanguageAnalyzer,
  ParsedFile,
  SymbolDefinition,
  TokenContext,
} from '../../core/types';
import { parseJavaFile, sanitizeJavaSource } from './javaParser';
import { discoverJavaAdditionalSourceRoots } from './javaModuleDiscovery';

const JAVA_KEYWORDS = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char',
  'class', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum',
  'extends', 'final', 'finally', 'float', 'for', 'goto', 'if', 'implements',
  'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new',
  'package', 'private', 'protected', 'public', 'record', 'return', 'sealed',
  'non-sealed', 'short', 'static', 'strictfp', 'super', 'switch',
  'synchronized', 'this', 'throw', 'throws', 'transient', 'try', 'void',
  'volatile', 'while', 'yield', 'permits', 'var', 'true', 'false', 'null',
]);

const JDK_PREFIXES = [
  'java.',
  'javax.',
  'jdk.',
  'sun.',
  'com.sun.',
  'org.w3c.dom',
  'org.xml.sax',
];

const REVERSE_DOMAIN_TLDS = new Set([
  'com', 'org', 'net', 'io', 'edu', 'gov', 'dev', 'app',
  'co', 'uk', 'de', 'fr', 'jp', 'cn', 'au', 'ca', 'me', 'info', 'biz',
]);

const JAVA_LANG_TYPES = new Set([
  'Object', 'String', 'StringBuilder', 'StringBuffer', 'CharSequence',
  'Boolean', 'Byte', 'Short', 'Integer', 'Long', 'Float', 'Double', 'Character', 'Void', 'Number',
  'Class', 'System', 'Math', 'StrictMath', 'Runtime', 'Process', 'ClassLoader', 'Package',
  'Thread', 'Runnable', 'ThreadLocal', 'InheritableThreadLocal', 'StackTraceElement',
  'Comparable', 'Iterable', 'Cloneable', 'AutoCloseable', 'Readable', 'Appendable',
  'Enum', 'Record', 'Throwable', 'Exception', 'RuntimeException', 'Error',
  'AssertionError', 'OutOfMemoryError', 'StackOverflowError',
  'IllegalArgumentException', 'IllegalStateException', 'NullPointerException',
  'UnsupportedOperationException', 'IndexOutOfBoundsException', 'ArrayIndexOutOfBoundsException',
  'StringIndexOutOfBoundsException', 'ClassCastException', 'ClassNotFoundException',
  'IllegalAccessException', 'InterruptedException', 'NumberFormatException',
  'Override', 'Deprecated', 'SuppressWarnings', 'FunctionalInterface', 'SafeVarargs',
]);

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

export class JavaAnalyzer implements LanguageAnalyzer {
  readonly id = 'java';
  readonly extensions = ['.java'];

  matchesFile(filePath: string): boolean {
    return filePath.endsWith('.java');
  }

  parseFile(content: string, filePath: string): ParsedFile {
    return parseJavaFile(content, filePath);
  }

  inferSourceRoot(filePath: string, packageName?: string): string {
    const normalized = filePath.replace(/^\/+/, '');
    const lastSlash = normalized.lastIndexOf('/');
    const dirPath = lastSlash !== -1 ? normalized.slice(0, lastSlash) : '';

    if (packageName) {
      const pkgPath = packageName.replace(/\./g, '/');
      if (dirPath === pkgPath) {
        return '';
      }
      if (dirPath.endsWith(`/${pkgPath}`)) {
        return dirPath.slice(0, dirPath.length - pkgPath.length - 1);
      }
    }

    // Fallback: look for standard Maven/Gradle source root markers
    const markers = ['src/main/java', 'src/test/java', 'src/it/java', 'src'];
    for (const marker of markers) {
      const idx = dirPath.indexOf(marker);
      if (idx !== -1) {
        const end = idx + marker.length;
        if (end === dirPath.length || dirPath[end] === '/') {
          return dirPath.slice(0, end);
        }
      }
    }

    return dirPath;
  }

  resolveImportCandidatePaths(imp: ImportDeclaration, sourceRoot: string): string[] {
    if (imp.isWildcard && !imp.isStatic) {
      return [];
    }

    const roots = [sourceRoot];
    // If viewing a file in src/test/java, also check src/main/java
    if (sourceRoot.includes('src/test/java')) {
      roots.push(sourceRoot.replace('src/test/java', 'src/main/java'));
    }

    const candidates: string[] = [];
    const addCandidate = (relJavaPath: string) => {
      for (const r of roots) {
        const full = joinRepoPath(r, relJavaPath);
        if (!candidates.includes(full)) {
          candidates.push(full);
        }
      }
    };

    if (imp.isStatic) {
      // import static com.example.MyUtils.helper; or import static com.example.MyUtils.*;
      if (imp.packageName && imp.typeName && imp.typeName !== '*') {
        const pkgDir = imp.packageName.replace(/\./g, '/');
        addCandidate(`${pkgDir}/${imp.typeName}.java`);

        // In case packageName contains an enclosing outer class: com.example.Outer.Inner.CONST
        const pkgSegments = imp.packageName.split('.');
        const firstUpperIdx = pkgSegments.findIndex((seg) => /^[A-Z]/.test(seg));
        if (firstUpperIdx !== -1) {
          const outerPkg = pkgSegments.slice(0, firstUpperIdx).join('/');
          const outerClass = pkgSegments[firstUpperIdx];
          addCandidate(outerPkg ? `${outerPkg}/${outerClass}.java` : `${outerClass}.java`);
        }
      }
      return candidates;
    }

    // Non-static import: e.g. com.example.service.UserService or com.example.Outer.Inner
    const pkgSegments = imp.packageName ? imp.packageName.split('.') : [];
    const firstUpperIdx = pkgSegments.findIndex((seg) => /^[A-Z]/.test(seg));

    // If an earlier segment starts with an uppercase letter, it is very likely an Outer class
    if (firstUpperIdx !== -1) {
      const outerPkg = pkgSegments.slice(0, firstUpperIdx).join('/');
      const outerClass = pkgSegments[firstUpperIdx];
      addCandidate(outerPkg ? `${outerPkg}/${outerClass}.java` : `${outerClass}.java`);
    }

    const directRel = imp.packageName
      ? `${imp.packageName.replace(/\./g, '/')}/${imp.typeName}.java`
      : `${imp.typeName}.java`;
    addCandidate(directRel);

    return candidates;
  }

  resolveSamePackagePath(typeName: string, currentFilePath: string): string {
    const normalized = currentFilePath.replace(/^\/+/, '');
    const lastSlash = normalized.lastIndexOf('/');
    const dir = lastSlash !== -1 ? normalized.slice(0, lastSlash) : '';
    return dir ? `${dir}/${typeName}.java` : `${typeName}.java`;
  }

  isExternalStandardImport(imp: ImportDeclaration, currentPackage?: string): boolean {
    const full = imp.packageName ? `${imp.packageName}.${imp.typeName}` : imp.importedPath;
    for (const prefix of JDK_PREFIXES) {
      if (full.startsWith(prefix)) {
        if (currentPackage && currentPackage.startsWith(prefix)) {
          return false;
        }
        return true;
      }
    }
    return false;
  }

  isLikelyProjectImport(imp: ImportDeclaration, currentPackage?: string): boolean {
    if (this.isExternalStandardImport(imp, currentPackage)) {
      return false;
    }
    if (!currentPackage || !imp.packageName) {
      return true;
    }

    const segments = currentPackage.split('.').filter(Boolean);
    if (segments.length === 0) {
      return true;
    }

    const prefixLength =
      segments.length >= 2 && REVERSE_DOMAIN_TLDS.has(segments[0].toLowerCase()) ? 2 : 1;
    const projectPrefix = segments.slice(0, prefixLength).join('.');

    return (
      imp.packageName === projectPrefix ||
      imp.packageName.startsWith(`${projectPrefix}.`)
    );
  }

  isBuiltinType(typeName: string): boolean {
    return JAVA_LANG_TYPES.has(typeName);
  }

  discoverAdditionalSourceRoots(
    sourceRoot: string,
    fetchFile: (repoFilePath: string) => Promise<string | null>,
  ): Promise<string[]> {
    return discoverJavaAdditionalSourceRoots(sourceRoot, fetchFile);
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
    targetPackage?: string,
  ): Array<{ symbol: SymbolDefinition; relation: 'extends' | 'implements' }> {
    const results: Array<{ symbol: SymbolDefinition; relation: 'extends' | 'implements' }> = [];
    if (!targetTypeName) {
      return results;
    }

    // If the file is in a different package and explicitly imports a different class
    // with the same simple name, ignore it to avoid false positives.
    if (targetPackage && parsedFile.packageName && parsedFile.packageName !== targetPackage) {
      const conflictingImport = parsedFile.imports.find(
        (imp) =>
          !imp.isStatic &&
          !imp.isWildcard &&
          imp.typeName === targetTypeName &&
          imp.packageName &&
          imp.packageName !== targetPackage &&
          !imp.packageName.startsWith(`${targetPackage}.`),
      );
      if (conflictingImport) {
        return results;
      }
    }

    const escapedTarget = targetTypeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const implementsPattern = new RegExp(`\\bimplements\\b[^{]*\\b${escapedTarget}\\b`);

    for (const sym of parsedFile.symbols) {
      if (
        sym.kind !== 'class' &&
        sym.kind !== 'interface' &&
        sym.kind !== 'enum' &&
        sym.kind !== 'record'
      ) {
        continue;
      }
      if (!sym.superTypes || !sym.superTypes.includes(targetTypeName)) {
        continue;
      }

      let relation: 'extends' | 'implements' = 'extends';
      if (sym.kind !== 'interface') {
        const startIdx = Math.max(0, sym.line - 1);
        const endIdx = Math.min(parsedFile.lines.length, sym.line + 5);
        const headerSlice = sanitizeJavaSource(parsedFile.lines.slice(startIdx, endIdx).join('\n'));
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

    const sanitizedLine = sanitizeJavaSource(lineText);
    const trimmed = sanitizedLine.trim();
    if (!trimmed) {
      return null;
    }

    const isImportLine = /^import\s+/.test(trimmed);
    const isPackageLine = /^package\s+/.test(trimmed);

    // Check if the character at `column` (or `column - 1`) in sanitizedLine is part of a Java identifier
    const isIdentChar = (c: string) => /[A-Za-z0-9_$]/.test(c);
    let pos = column;
    if (!isIdentChar(sanitizedLine[pos])) {
      if (pos > 0 && isIdentChar(sanitizedLine[pos - 1])) {
        pos = pos - 1;
      } else {
        return null;
      }
    }

    let start = pos;
    while (start > 0 && isIdentChar(sanitizedLine[start - 1])) {
      start--;
    }
    let end = pos;
    while (end < sanitizedLine.length && isIdentChar(sanitizedLine[end])) {
      end++;
    }

    const token = sanitizedLine.slice(start, end);
    if (!token || /^[0-9]/.test(token)) {
      return null;
    }

    const afterToken = sanitizedLine.slice(end).trimStart();
    const isMethodCall = afterToken.startsWith('(');
    const argCount = isMethodCall ? countCallArguments(afterToken) : undefined;

    // Allow `super` or constructor call `this(...)`, otherwise ignore keywords (except on import lines)
    if (JAVA_KEYWORDS.has(token) && token !== 'super' && !(token === 'this' && isMethodCall)) {
      return null;
    }

    // Check if preceded by `.` to extract qualifier (e.g. `userService.findUser`, `new UserService().findUser`, `((CompositeFilter) f).addFilter`, `this.field`)
    let qualifier: string | undefined;
    const beforeToken = sanitizedLine.slice(0, start).trimEnd();
    const isDotAccess = beforeToken.endsWith('.');
    if (isDotAccess) {
      const beforeDot = beforeToken.slice(0, beforeToken.length - 1).trimEnd();
      // Case 1: `new SomeClass(...).method()`
      const newCtorMatch = beforeDot.match(
        /\bnew\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^<>]*>)?\s*\([^()]*\)$/,
      );
      // Case 2: Cast expression `((SomeClass) expr).method()`
      const castMatch = beforeDot.match(
        /\(\s*\(\s*([A-Za-z_$][A-Za-z0-9_$.]*)\s*(?:<[^<>]*>)?\s*\)\s*[^()]+\)$/,
      );
      if (newCtorMatch) {
        qualifier = newCtorMatch[1];
      } else if (castMatch) {
        const castParts = castMatch[1].split('.');
        qualifier = castParts[castParts.length - 1];
      } else {
        // Case 3: `identifier.member`, `this.identifier.member`, or `Outer.Inner.MEMBER`
        const chainMatch = beforeDot.match(/([A-Za-z_$][A-Za-z0-9_$.]*)$/);
        if (chainMatch) {
          let chain = chainMatch[1];
          if (chain.startsWith('this.') && chain.length > 5) {
            chain = chain.slice(5);
          }
          const parts = chain.split('.');
          if (parts.length > 1 && /^[A-Z]/.test(parts[0])) {
            qualifier = chain;
          } else {
            qualifier = parts[parts.length - 1];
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
      isImportLine,
      isPackageLine,
    };
  }
}

export const javaAnalyzer = new JavaAnalyzer();

import {
  ImportDeclaration,
  ParsedFile,
  SymbolDefinition,
  SymbolKind,
  VariableDeclaration,
} from '../../core/types';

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

const MODIFIERS = new Set([
  'public', 'protected', 'private', 'static', 'final', 'abstract',
  'synchronized', 'native', 'strictfp', 'transient', 'volatile',
  'default', 'sealed', 'non-sealed',
]);

/**
 * Replaces comments and string/character literal contents with spaces while
 * preserving all newline characters (`\n`) so line numbers and column offsets
 * remain identical to the original source text.
 */
export function sanitizeJavaSource(source: string): string {
  const chars = Array.from(source);
  const len = chars.length;
  let i = 0;

  while (i < len) {
    const ch = chars[i];
    const next = i + 1 < len ? chars[i + 1] : '';
    const next2 = i + 2 < len ? chars[i + 2] : '';

    // Single-line comment //
    if (ch === '/' && next === '/') {
      while (i < len && chars[i] !== '\n') {
        chars[i] = ' ';
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < len && !(chars[i] === '*' && i + 1 < len && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') {
          chars[i] = ' ';
        }
        i++;
      }
      if (i < len) {
        chars[i] = ' ';
        if (i + 1 < len) chars[i + 1] = ' ';
        i += 2;
      }
      continue;
    }

    // Text block """ ... """
    if (ch === '"' && next === '"' && next2 === '"') {
      chars[i] = '"';
      chars[i + 1] = ' ';
      chars[i + 2] = ' ';
      i += 3;
      while (
        i < len &&
        !(chars[i] === '"' && i + 1 < len && chars[i + 1] === '"' && i + 2 < len && chars[i + 2] === '"')
      ) {
        if (chars[i] === '\\' && i + 1 < len) {
          if (chars[i] !== '\n') chars[i] = ' ';
          if (chars[i + 1] !== '\n') chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (chars[i] !== '\n') {
          chars[i] = ' ';
        }
        i++;
      }
      if (i < len) {
        chars[i] = ' ';
        if (i + 1 < len) chars[i + 1] = ' ';
        if (i + 2 < len) chars[i + 2] = '"';
        i += 3;
      }
      continue;
    }

    // Standard string literal "..."
    if (ch === '"') {
      i++;
      while (i < len && chars[i] !== '"' && chars[i] !== '\n') {
        if (chars[i] === '\\' && i + 1 < len) {
          chars[i] = ' ';
          if (chars[i + 1] !== '\n') chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        chars[i] = ' ';
        i++;
      }
      if (i < len && chars[i] === '"') {
        i++;
      }
      continue;
    }

    // Character literal '...'
    if (ch === "'") {
      i++;
      while (i < len && chars[i] !== "'" && chars[i] !== '\n') {
        if (chars[i] === '\\' && i + 1 < len) {
          chars[i] = ' ';
          if (chars[i + 1] !== '\n') chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        chars[i] = ' ';
        i++;
      }
      if (i < len && chars[i] === "'") {
        i++;
      }
      continue;
    }

    i++;
  }

  return chars.join('');
}

/**
 * Strips generic type parameters `<...>` and array brackets `[]` from a raw type string,
 * returning the simple base type name (e.g. `List<User>` -> `List`, `Map.Entry<K, V>` -> `Entry` or `Map.Entry`).
 */
export function normalizeTypeName(rawType: string): string {
  let cleaned = rawType.trim();
  // Remove annotations like @Nullable
  cleaned = cleaned.replace(/@[A-Za-z_$][A-Za-z0-9_$]*(\s*\([^)]*\))?\s*/g, '').trim();
  // Strip generic arguments iteratively
  let prev = '';
  while (prev !== cleaned) {
    prev = cleaned;
    cleaned = cleaned.replace(/<[^<>]*>/g, '');
  }
  // Remove array dimensions and varargs
  cleaned = cleaned.replace(/(\[\]|\.\.\.)+/g, '').trim();
  // Take last segment if package-qualified, except keep simple identifier
  const parts = cleaned.split('.');
  return parts[parts.length - 1].trim();
}

export function parseImportStatement(
  importedPath: string,
  isStatic: boolean,
  line: number,
  raw: string,
): ImportDeclaration {
  const isWildcard = importedPath.endsWith('.*');
  const segments = importedPath.split('.');

  if (isStatic) {
    if (isWildcard) {
      // import static com.example.MyUtils.*;
      const typeName = segments.length >= 2 ? segments[segments.length - 2] : '*';
      const packageName = segments.slice(0, Math.max(0, segments.length - 2)).join('.');
      return {
        raw,
        importedPath,
        packageName,
        typeName,
        memberName: '*',
        isStatic: true,
        isWildcard: true,
        line,
      };
    } else {
      // import static com.example.MyUtils.someHelper;
      const memberName = segments[segments.length - 1];
      const typeName = segments.length >= 2 ? segments[segments.length - 2] : memberName;
      const packageName = segments.slice(0, Math.max(0, segments.length - 2)).join('.');
      return {
        raw,
        importedPath,
        packageName,
        typeName,
        memberName,
        isStatic: true,
        isWildcard: false,
        line,
      };
    }
  }

  if (isWildcard) {
    // import com.example.model.*;
    const packageName = segments.slice(0, segments.length - 1).join('.');
    return {
      raw,
      importedPath,
      packageName,
      typeName: '*',
      isStatic: false,
      isWildcard: true,
      line,
    };
  }

  // Standard or nested type import: e.g. com.example.UserService or com.example.Outer.Inner
  const typeName = segments[segments.length - 1];
  const packageName = segments.slice(0, segments.length - 1).join('.');
  return {
    raw,
    importedPath,
    packageName,
    typeName,
    isStatic: false,
    isWildcard: false,
    line,
  };
}

interface ScopeEntry {
  kind: 'type' | 'method' | 'block';
  name?: string;
  symbolKind?: SymbolKind;
  braceDepth: number;
  startLine: number;
  symbolRef?: SymbolDefinition;
  enumInConstantsSection?: boolean;
}

export function parseParameters(
  paramListRaw: string,
  line: number,
  scopeStartLine: number,
  scopeEndLine: number,
): VariableDeclaration[] {
  const results: VariableDeclaration[] = [];
  const trimmed = paramListRaw.trim();
  if (!trimmed) return results;

  // Split by comma at top-level generic depth
  const parts: string[] = [];
  let current = '';
  let angleDepth = 0;
  let parenDepth = 0;
  for (const ch of trimmed) {
    if (ch === '<') angleDepth++;
    else if (ch === '>') angleDepth = Math.max(0, angleDepth - 1);
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);

    if (ch === ',' && angleDepth === 0 && parenDepth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) {
    parts.push(current.trim());
  }

  for (const part of parts) {
    // Remove annotations and `final`
    let clean = part
      .replace(/@[A-Za-z_$][A-Za-z0-9_$]*(\s*\([^)]*\))?\s*/g, ' ')
      .replace(/\bfinal\b/g, ' ')
      .trim();
    if (!clean) continue;

    // Match `<Type> <paramName>` (with optional trailing `[]`)
    const match = clean.match(/^(.+?)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\[\s*\])*$/s);
    if (match) {
      const typeName = normalizeTypeName(match[1]);
      const name = match[2];
      if (typeName && name && !JAVA_KEYWORDS.has(name)) {
        results.push({
          name,
          typeName,
          line,
          scopeStartLine,
          scopeEndLine,
        });
      }
    }
  }

  return results;
}

export function parseJavaFile(content: string, filePath: string): ParsedFile {
  const rawLines = content.split(/\r?\n/);
  const sanitized = sanitizeJavaSource(content);
  const sanitizedLines = sanitized.split(/\r?\n/);

  let packageName: string | undefined;
  const imports: ImportDeclaration[] = [];
  const symbols: SymbolDefinition[] = [];
  const variables: VariableDeclaration[] = [];

  // Build line offset lookup for fast index -> 1-based line number conversion
  const lineStartOffsets: number[] = [0];
  for (let i = 0; i < sanitized.length; i++) {
    if (sanitized[i] === '\n') {
      lineStartOffsets.push(i + 1);
    }
  }

  const getLineAtOffset = (offset: number): number => {
    let low = 0;
    let high = lineStartOffsets.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (lineStartOffsets[mid] <= offset) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return Math.max(1, low);
  };

  // 1. Parse package and import declarations line-by-line
  for (let i = 0; i < sanitizedLines.length; i++) {
    const lineNum = i + 1;
    const line = sanitizedLines[i].trim();
    if (!line) continue;

    if (!packageName) {
      const pkgMatch = line.match(/^package\s+([A-Za-z_$][A-Za-z0-9_$.]*)\s*;/);
      if (pkgMatch) {
        packageName = pkgMatch[1];
        continue;
      }
    }

    const importMatch = line.match(/^import\s+(static\s+)?([A-Za-z_$][A-Za-z0-9_$.*(]*?)\s*;/);
    if (importMatch) {
      const isStatic = Boolean(importMatch[1]);
      const importedPath = importMatch[2].trim();
      imports.push(parseImportStatement(importedPath, isStatic, lineNum, rawLines[i].trim()));
    }
  }

  // 2. Scan statements and blocks across sanitized content for types, methods, constructors, fields, and local vars
  const scopeStack: ScopeEntry[] = [];
  let braceDepth = 0;
  let statementStart = 0;
  let parenDepth = 0;
  let angleDepth = 0;

  const currentTypeScope = (): ScopeEntry | undefined => {
    for (let idx = scopeStack.length - 1; idx >= 0; idx--) {
      if (scopeStack[idx].kind === 'type') return scopeStack[idx];
    }
    return undefined;
  };

  const currentMethodScope = (): ScopeEntry | undefined => {
    for (let idx = scopeStack.length - 1; idx >= 0; idx--) {
      if (scopeStack[idx].kind === 'method') return scopeStack[idx];
    }
    return undefined;
  };

  const stripLeadingAnnotations = (text: string, baseOffset: number): { text: string; offset: number } => {
    let idx = 0;
    const len = text.length;
    while (idx < len) {
      while (idx < len && /\s/.test(text[idx])) idx++;
      if (text[idx] === '@' && !text.slice(idx).startsWith('@interface')) {
        idx++;
        while (idx < len && /[A-Za-z0-9_$.]/.test(text[idx])) idx++;
        while (idx < len && /\s/.test(text[idx])) idx++;
        if (text[idx] === '(') {
          let p = 1;
          idx++;
          while (idx < len && p > 0) {
            if (text[idx] === '(') p++;
            else if (text[idx] === ')') p--;
            idx++;
          }
        }
      } else {
        break;
      }
    }
    return { text: text.slice(idx), offset: baseOffset + idx };
  };

  const extractSuperTypes = (clauseText: string): string[] => {
    const result: string[] = [];
    if (!clauseText) return result;
    // Remove generic parameters <...>
    let clean = clauseText;
    let prev = '';
    while (prev !== clean) {
      prev = clean;
      clean = clean.replace(/<[^<>]*>/g, '');
    }
    // Strip sealed `permits ...` clause (those are subtypes, not supertypes)
    clean = clean.replace(/\bpermits\b[\s\S]*$/, '');
    const keywordsRemoved = clean.replace(/\b(extends|implements)\b/g, ',');
    for (const part of keywordsRemoved.split(',')) {
      const normalized = normalizeTypeName(part);
      if (normalized && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(normalized) && !JAVA_KEYWORDS.has(normalized)) {
        result.push(normalized);
      }
    }
    return result;
  };

  const processDeclarationBeforeBrace = (rawSegment: string, segmentStartOffset: number, openBraceDepth: number) => {
    const { text: stripped, offset: strippedOffset } = stripLeadingAnnotations(rawSegment, segmentStartOffset);
    const trimmed = stripped.trim();
    if (!trimmed) {
      scopeStack.push({ kind: 'block', braceDepth: openBraceDepth, startLine: getLineAtOffset(segmentStartOffset) });
      return;
    }

    // Check for Type declaration: class, interface, enum, record, @interface
    const typeRegex =
      /\b(@interface|class|interface|enum|record)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*<[\s\S]*?>)?(?:\s*\(([\s\S]*?)\))?([\s\S]*)$/;
    const typeMatch = stripped.match(typeRegex);
    if (typeMatch && typeMatch.index !== undefined) {
      const rawKind = typeMatch[1];
      const typeName = typeMatch[2];
      const recordParamsRaw = typeMatch[3];
      const inheritanceClause = typeMatch[4] || '';
      const nameIndexInStripped =
        typeMatch.index + typeMatch[0].indexOf(typeName, rawKind.length);
      const declLine = getLineAtOffset(strippedOffset + nameIndexInStripped);

      const kind: SymbolKind =
        rawKind === '@interface'
          ? 'annotation'
          : (rawKind as 'class' | 'interface' | 'enum' | 'record');

      const enclosingType = currentTypeScope();
      const superTypes = extractSuperTypes(inheritanceClause);
      const isStatic = /\bstatic\b/.test(stripped.slice(0, typeMatch.index));

      const sym: SymbolDefinition = {
        name: typeName,
        kind,
        line: declLine,
        parentType: enclosingType?.name,
        superTypes: superTypes.length > 0 ? superTypes : undefined,
        isStatic,
      };
      symbols.push(sym);

      if (kind === 'record' && recordParamsRaw) {
        const recordComponents = parseParameters(recordParamsRaw, declLine, declLine, rawLines.length);
        for (const comp of recordComponents) {
          symbols.push({
            name: comp.name,
            kind: 'field',
            line: comp.line,
            parentType: typeName,
            typeName: comp.typeName,
          });
          symbols.push({
            name: comp.name,
            kind: 'method',
            line: comp.line,
            parentType: typeName,
            typeName: comp.typeName,
          });
        }
      }

      scopeStack.push({
        kind: 'type',
        name: typeName,
        symbolKind: kind,
        braceDepth: openBraceDepth,
        startLine: declLine,
        symbolRef: sym,
        enumInConstantsSection: kind === 'enum',
      });
      return;
    }

    const activeType = currentTypeScope();
    const activeMethod = currentMethodScope();

    // If this `{` is part of an array initializer or anonymous class assignment (`Type name = ... {`),
    // record the field or local variable declaration on the left-hand side of `=`.
    if (stripped.includes('=')) {
      processStatementBeforeSemicolon(rawSegment, segmentStartOffset, openBraceDepth - 1);
    }

    // Check if we are directly inside a type body (and not already inside a method)
    if (activeType && !activeMethod && activeType.braceDepth === openBraceDepth - 1) {
      // Check for constructor or method declaration
      const methodOrCtorMatch = stripped.match(
        /^([\s\S]*?)\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([\s\S]*?)\)\s*(?:throws\s+[\s\S]+)?$/,
      );
      if (methodOrCtorMatch) {
        const prefix = methodOrCtorMatch[1].trim();
        const memberName = methodOrCtorMatch[2];
        const paramsRaw = methodOrCtorMatch[3];

        if (!JAVA_KEYWORDS.has(memberName)) {
          const nameOffset = stripped.lastIndexOf(memberName, stripped.indexOf('('));
          const declLine = getLineAtOffset(strippedOffset + Math.max(0, nameOffset));
          const isCtor = memberName === activeType.name && (!prefix || prefix.split(/\s+/).every((tok) => MODIFIERS.has(tok)));
          const isStatic = /\bstatic\b/.test(prefix);

          let returnType: string | undefined;
          if (!isCtor) {
            // Strip modifiers and leading type parameters `<...>` from prefix
            let cleanPrefix = prefix.replace(/^(\s*(public|protected|private|static|final|abstract|synchronized|native|strictfp|default)\b\s*)*/g, '').trim();
            if (cleanPrefix.startsWith('<')) {
              let depth = 0;
              let idx = 0;
              while (idx < cleanPrefix.length) {
                if (cleanPrefix[idx] === '<') depth++;
                else if (cleanPrefix[idx] === '>') {
                  depth--;
                  if (depth === 0) {
                    idx++;
                    break;
                  }
                }
                idx++;
              }
              cleanPrefix = cleanPrefix.slice(idx).trim();
            }
            returnType = normalizeTypeName(cleanPrefix) || 'void';
          }

          const sym: SymbolDefinition = {
            name: memberName,
            kind: isCtor ? 'constructor' : 'method',
            line: declLine,
            parentType: activeType.name,
            typeName: isCtor ? activeType.name : returnType,
            isStatic,
          };
          const params = parseParameters(paramsRaw, declLine, declLine, rawLines.length);
          sym.parameters = params;
          symbols.push(sym);
          variables.push(...params);

          scopeStack.push({
            kind: 'method',
            name: memberName,
            braceDepth: openBraceDepth,
            startLine: declLine,
            symbolRef: sym,
          });
          return;
        }
      }
    }

    //Inside a method: check for catch (ExceptionType e) or enhanced for (ItemType item : list)
    if (activeMethod) {
      const catchMatch = stripped.match(/\bcatch\s*\(\s*(?:final\s+)?([A-Za-z_$][A-Za-z0-9_$.<>[\]| ]*?)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\)/);
      if (catchMatch) {
        const rawCatchType = catchMatch[1].split('|')[0].trim();
        const varName = catchMatch[2];
        const declLine = getLineAtOffset(strippedOffset + (catchMatch.index || 0));
        variables.push({
          name: varName,
          typeName: normalizeTypeName(rawCatchType),
          line: declLine,
          scopeStartLine: declLine,
          scopeEndLine: rawLines.length,
        });
      }

      const forEachMatch = stripped.match(/\bfor\s*\(\s*(?:final\s+)?([A-Za-z_$][A-Za-z0-9_$.<>[\]]*?)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*:/);
      if (forEachMatch) {
        const typeName = normalizeTypeName(forEachMatch[1]);
        const varName = forEachMatch[2];
        const declLine = getLineAtOffset(strippedOffset + (forEachMatch.index || 0));
        if (typeName && !JAVA_KEYWORDS.has(varName)) {
          variables.push({
            name: varName,
            typeName,
            line: declLine,
            scopeStartLine: declLine,
            scopeEndLine: rawLines.length,
          });
        }
      }

      const tryResourceMatch = stripped.match(/\btry\s*\(\s*(?:final\s+)?([A-Za-z_$][A-Za-z0-9_$.<>[\]]*?)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/);
      if (tryResourceMatch) {
        const typeName = normalizeTypeName(tryResourceMatch[1]);
        const varName = tryResourceMatch[2];
        const declLine = getLineAtOffset(strippedOffset + (tryResourceMatch.index || 0));
        if (typeName && !JAVA_KEYWORDS.has(varName)) {
          variables.push({
            name: varName,
            typeName,
            line: declLine,
            scopeStartLine: declLine,
            scopeEndLine: rawLines.length,
          });
        }
      }
    }

    scopeStack.push({
      kind: 'block',
      braceDepth: openBraceDepth,
      startLine: getLineAtOffset(segmentStartOffset),
    });
  };

  const processEnumConstantsChunk = (chunk: string, chunkStartOffset: number, enumTypeName: string) => {
    // Split top-level commas (outside parentheses and braces)
    let depthParen = 0;
    let depthBrace = 0;
    let itemStart = 0;

    const flushConstant = (rawConst: string, constOffset: number) => {
      const { text: stripped, offset: strippedOff } = stripLeadingAnnotations(rawConst, constOffset);
      const match = stripped.match(/^\s*([A-Za-z_$][A-Za-z0-9_$]*)/);
      if (match) {
        const constName = match[1];
        if (!JAVA_KEYWORDS.has(constName)) {
          const nameIdx = stripped.indexOf(constName);
          const line = getLineAtOffset(strippedOff + nameIdx);
          symbols.push({
            name: constName,
            kind: 'field',
            line,
            parentType: enumTypeName,
            typeName: enumTypeName,
            isStatic: true,
          });
        }
      }
    };

    for (let idx = 0; idx < chunk.length; idx++) {
      const c = chunk[idx];
      if (c === '(') depthParen++;
      else if (c === ')') depthParen = Math.max(0, depthParen - 1);
      else if (c === '{') depthBrace++;
      else if (c === '}') depthBrace = Math.max(0, depthBrace - 1);
      else if (c === ',' && depthParen === 0 && depthBrace === 0) {
        flushConstant(chunk.slice(itemStart, idx), chunkStartOffset + itemStart);
        itemStart = idx + 1;
      }
    }
    if (itemStart < chunk.length) {
      flushConstant(chunk.slice(itemStart), chunkStartOffset + itemStart);
    }
  };

  const processStatementBeforeSemicolon = (rawSegment: string, segmentStartOffset: number, currentDepth: number) => {
    const activeType = currentTypeScope();
    const activeMethod = currentMethodScope();

    // If inside an enum's constant section before the first `;`
    if (activeType && activeType.enumInConstantsSection && !activeMethod && activeType.braceDepth === currentDepth) {
      activeType.enumInConstantsSection = false;
      processEnumConstantsChunk(rawSegment, segmentStartOffset, activeType.name!);
      return;
    }

    const { text: stripped, offset: strippedOffset } = stripLeadingAnnotations(rawSegment, segmentStartOffset);
    const trimmed = stripped.trim();
    if (!trimmed || trimmed.startsWith('package ') || trimmed.startsWith('import ')) {
      return;
    }

    // 1. Inside a Type body (not inside a method): could be an interface/abstract method or a field declaration
    if (activeType && !activeMethod && activeType.braceDepth === currentDepth) {
      // Check abstract/interface method (no `{`, ends with `;` and has no `=` before `(`)
      const eqIdx = stripped.indexOf('=');
      const openParenIdx = stripped.indexOf('(');
      if (openParenIdx !== -1 && (eqIdx === -1 || openParenIdx < eqIdx)) {
        const methodMatch = stripped.match(
          /^([\s\S]*?)\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([\s\S]*?)\)\s*(?:default\s+[\s\S]+|throws\s+[\s\S]+)?$/,
        );
        if (methodMatch) {
          const prefix = methodMatch[1].trim();
          const methodName = methodMatch[2];
          const paramsRaw = methodMatch[3];
          if (!JAVA_KEYWORDS.has(methodName)) {
            const nameOffset = stripped.lastIndexOf(methodName, openParenIdx);
            const declLine = getLineAtOffset(strippedOffset + Math.max(0, nameOffset));
            const isStatic = /\bstatic\b/.test(prefix);
            let cleanPrefix = prefix
              .replace(/^(\s*(public|protected|private|static|final|abstract|synchronized|native|strictfp|default)\b\s*)*/g, '')
              .trim();
            const returnType = normalizeTypeName(cleanPrefix) || 'void';

            const params = parseParameters(paramsRaw, declLine, declLine, declLine);
            symbols.push({
              name: methodName,
              kind: 'method',
              line: declLine,
              parentType: activeType.name,
              typeName: returnType,
              parameters: params,
              isStatic,
            });
            return;
          }
        }
      }

      // Otherwise check for Field declaration: `[modifiers] Type fieldName [= ...]`
      const beforeAssign = eqIdx !== -1 ? stripped.slice(0, eqIdx) : stripped;
      const cleanBeforeAssign = beforeAssign
        .replace(/\b(public|protected|private|static|final|transient|volatile)\b/g, ' ')
        .trim();

      // Match `<Type> <fieldName1> [, <fieldName2>]`
      const fieldMatch = cleanBeforeAssign.match(/^([A-Za-z_$][A-Za-z0-9_$.<>[\], ?]*?)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*\[\s*\])*$/);
      if (fieldMatch) {
        const rawType = fieldMatch[1].trim();
        const fieldName = fieldMatch[2].trim();
        const typeName = normalizeTypeName(rawType);
        if (typeName && fieldName && !JAVA_KEYWORDS.has(fieldName) && !JAVA_KEYWORDS.has(typeName)) {
          const nameOffset = beforeAssign.lastIndexOf(fieldName);
          const declLine = getLineAtOffset(strippedOffset + Math.max(0, nameOffset));
          const isStatic = /\bstatic\b/.test(beforeAssign);
          symbols.push({
            name: fieldName,
            kind: 'field',
            line: declLine,
            parentType: activeType.name,
            typeName,
            isStatic,
          });
        }
      }
      return;
    }

    // 2. Inside a Method body: check for local variable declaration
    if (activeMethod) {
      const eqIdx = stripped.indexOf('=');
      const beforeAssign = (eqIdx !== -1 ? stripped.slice(0, eqIdx) : stripped)
        .replace(/^\s*\bfinal\b\s*/, '')
        .trim();

      // Cannot start with return/throw/if/for/while/switch/case
      const localMatch = beforeAssign.match(/^([A-Za-z_$][A-Za-z0-9_$.<>[\], ?]*?)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*\[\s*\])*$/);
      if (localMatch) {
        const rawType = localMatch[1].trim();
        const varName = localMatch[2].trim();
        if (!JAVA_KEYWORDS.has(varName)) {
          let resolvedType = normalizeTypeName(rawType);
          if (resolvedType === 'var' && eqIdx !== -1) {
            const rhs = stripped.slice(eqIdx + 1).trim();
            const newMatch = rhs.match(/^new\s+([A-Za-z_$][A-Za-z0-9_$.]*)/);
            if (newMatch) {
              resolvedType = normalizeTypeName(newMatch[1]);
            }
          }
          if (resolvedType && (!JAVA_KEYWORDS.has(resolvedType) || resolvedType === 'int' || resolvedType === 'long' || resolvedType === 'boolean' || resolvedType === 'double' || resolvedType === 'float' || resolvedType === 'byte' || resolvedType === 'short' || resolvedType === 'char')) {
            const nameOffset = stripped.indexOf(varName);
            const declLine = getLineAtOffset(strippedOffset + Math.max(0, nameOffset));
            variables.push({
              name: varName,
              typeName: resolvedType,
              line: declLine,
              scopeStartLine: activeMethod.startLine,
              scopeEndLine: rawLines.length,
            });
          }
        }
      }
    }
  };

  for (let i = 0; i < sanitized.length; i++) {
    const ch = sanitized[i];
    if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === '{' && parenDepth === 0) {
      braceDepth++;
      const segment = sanitized.slice(statementStart, i);
      processDeclarationBeforeBrace(segment, statementStart, braceDepth);
      statementStart = i + 1;
    } else if (ch === '}' && parenDepth === 0) {
      // If we are closing an enum that never had a `;`, flush its constants!
      const activeType = currentTypeScope();
      if (activeType && activeType.enumInConstantsSection && activeType.braceDepth === braceDepth) {
        activeType.enumInConstantsSection = false;
        const segment = sanitized.slice(statementStart, i);
        processEnumConstantsChunk(segment, statementStart, activeType.name!);
      }

      const endLine = getLineAtOffset(i);
      while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1].braceDepth === braceDepth) {
        const popped = scopeStack.pop()!;
        if (popped.symbolRef) {
          popped.symbolRef.endLine = endLine;
        }
        if (popped.kind === 'method') {
          // Tighten scopeEndLine for variables declared in this method
          for (const v of variables) {
            if (v.scopeStartLine >= popped.startLine && v.scopeEndLine === rawLines.length) {
              v.scopeEndLine = endLine;
            }
          }
        }
      }
      braceDepth = Math.max(0, braceDepth - 1);
      statementStart = i + 1;
    } else if (ch === ';' && parenDepth === 0) {
      const segment = sanitized.slice(statementStart, i);
      processStatementBeforeSemicolon(segment, statementStart, braceDepth);
      statementStart = i + 1;
    }
  }

  return {
    filePath,
    packageName,
    imports,
    symbols,
    variables,
    lines: rawLines,
  };
}

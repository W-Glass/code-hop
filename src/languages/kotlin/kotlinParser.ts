import {
  ImportDeclaration,
  ParsedFile,
  SymbolDefinition,
  SymbolKind,
  VariableDeclaration,
} from '../../core/types';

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

/**
 * Replaces Kotlin comments (including nested block comments) and string/char
 * literal contents with spaces while preserving all newlines (`\n`) so line
 * numbers and column offsets remain identical to the original source.
 */
export function sanitizeKotlinSource(source: string): string {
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

    // Nested block comments /* ... /* ... */ ... */
    if (ch === '/' && next === '*') {
      let depth = 1;
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < len && depth > 0) {
        if (chars[i] === '/' && i + 1 < len && chars[i + 1] === '*') {
          depth++;
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (chars[i] === '*' && i + 1 < len && chars[i + 1] === '/') {
          depth--;
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (chars[i] !== '\n') {
          chars[i] = ' ';
        }
        i++;
      }
      continue;
    }

    // Raw triple-quoted string """..."""
    if (ch === '"' && next === '"' && next2 === '"') {
      chars[i] = '"';
      chars[i + 1] = ' ';
      chars[i + 2] = ' ';
      i += 3;
      while (
        i < len &&
        !(chars[i] === '"' && i + 1 < len && chars[i + 1] === '"' && i + 2 < len && chars[i + 2] === '"')
      ) {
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
    if (ch === '\'') {
      i++;
      while (i < len && chars[i] !== '\'' && chars[i] !== '\n') {
        if (chars[i] === '\\' && i + 1 < len) {
          chars[i] = ' ';
          if (chars[i + 1] !== '\n') chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        chars[i] = ' ';
        i++;
      }
      if (i < len && chars[i] === '\'') {
        i++;
      }
      continue;
    }

    i++;
  }

  return chars.join('');
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi + 1;
}

function findMatchingDelimiter(text: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === openCh) {
      depth++;
    } else if (ch === closeCh) {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function normalizeKotlinTypeName(rawType: string): string {
  let cleaned = rawType.trim();
  // Remove annotations like @Nullable
  cleaned = cleaned.replace(/@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?\s*/g, '');
  // Remove generic arguments iteratively
  let prev = '';
  while (prev !== cleaned) {
    prev = cleaned;
    cleaned = cleaned.replace(/<[^<>]*>/g, '');
  }
  // Remove nullable `?`, vararg, out/in variance, whitespace
  cleaned = cleaned.replace(/\?/g, '').replace(/\b(out|in|vararg|suspend)\b/g, '').trim();
  if (!cleaned) return '';
  // If qualified like `Filter.Result`, keep simple or dotted identifier
  const match = cleaned.match(/^[A-Za-z_][A-Za-z0-9_.]*/);
  if (!match) return '';
  const typeId = match[0];
  if (KOTLIN_KEYWORDS.has(typeId)) return '';
  return typeId;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  let parenDepth = 0;
  let angleDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '<') angleDepth++;
    else if (ch === '>') angleDepth = Math.max(0, angleDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (
      ch === ',' &&
      parenDepth === 0 &&
      angleDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0
    ) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) {
    parts.push(current);
  }
  return parts;
}

interface ParsedKotlinParam {
  name: string;
  typeName: string;
  isProperty: boolean;
  lineOffset: number;
}

function parseKotlinParameters(paramListText: string): ParsedKotlinParam[] {
  const results: ParsedKotlinParam[] = [];
  const parts = splitTopLevelCommas(paramListText);
  let searchPos = 0;

  for (const rawPart of parts) {
    const partIdx = paramListText.indexOf(rawPart, searchPos);
    const baseOffset = partIdx >= 0 ? partIdx : searchPos;
    searchPos = baseOffset + rawPart.length;

    // Strip default value `= ...` at top level
    let partNoDefault = rawPart;
    let paren = 0;
    let angle = 0;
    let brace = 0;
    for (let i = 0; i < rawPart.length; i++) {
      const ch = rawPart[i];
      if (ch === '(') paren++;
      else if (ch === ')') paren = Math.max(0, paren - 1);
      else if (ch === '<') angle++;
      else if (ch === '>') angle = Math.max(0, angle - 1);
      else if (ch === '{') brace++;
      else if (ch === '}') brace = Math.max(0, brace - 1);
      else if (ch === '=' && paren === 0 && angle === 0 && brace === 0) {
        partNoDefault = rawPart.slice(0, i);
        break;
      }
    }

    const colonIdx = partNoDefault.indexOf(':');
    if (colonIdx === -1) continue;

    const lhs = partNoDefault.slice(0, colonIdx).trim();
    const rhs = partNoDefault.slice(colonIdx + 1).trim();
    const isProperty = /\b(val|var)\b/.test(lhs);

    // Parameter name is the last identifier before `:`
    const nameMatch = lhs.match(/([A-Za-z_][A-Za-z0-9_]*)\s*$/);
    if (!nameMatch) continue;
    const name = nameMatch[1];
    if (KOTLIN_KEYWORDS.has(name)) continue;

    const typeName = normalizeKotlinTypeName(rhs);
    if (!typeName) continue;

    const nameIdx = rawPart.indexOf(name);
    results.push({
      name,
      typeName,
      isProperty,
      lineOffset: baseOffset + (nameIdx >= 0 ? nameIdx : 0),
    });
  }

  return results;
}

function extractKotlinSuperTypes(clauseText: string): string[] {
  const withoutWhere = clauseText.replace(/\bwhere\b[\s\S]*$/, '').trim();
  if (!withoutWhere) return [];

  const superTypes: string[] = [];
  const parts = splitTopLevelCommas(withoutWhere);

  for (const part of parts) {
    // Strip delegation `by expr`
    const beforeBy = part.replace(/\bby\b[\s\S]*$/, '').trim();
    // Strip constructor arguments `(...)`
    const beforeParen = beforeBy.replace(/\([\s\S]*$/, '').trim();
    const normalized = normalizeKotlinTypeName(beforeParen);
    if (normalized) {
      // Take simple name for qualified supertype or keep as-is
      const simple = normalized.includes('.') ? normalized.split('.').pop()! : normalized;
      if (simple && !KOTLIN_KEYWORDS.has(simple) && !superTypes.includes(simple)) {
        superTypes.push(simple);
      }
    }
  }

  return superTypes;
}

function inferTypeFromKotlinInitializer(initExpr: string): string {
  const trimmed = initExpr.trim();
  if (!trimmed) return '';
  // e.g. `UserService(...)` or `UserService<String>(...)`
  const ctorMatch = trimmed.match(/^([A-Z][A-Za-z0-9_]*)(?:\s*<[^<>]*>)?\s*\(/);
  if (ctorMatch && !KOTLIN_KEYWORDS.has(ctorMatch[1])) {
    return ctorMatch[1];
  }
  // e.g. `UserService.create(...)` or `Filter.Result.DENY`
  const staticMatch = trimmed.match(/^([A-Z][A-Za-z0-9_]*)\s*\./);
  if (staticMatch && !KOTLIN_KEYWORDS.has(staticMatch[1])) {
    return staticMatch[1];
  }
  return '';
}

interface BraceScope {
  kind: 'type' | 'companion' | 'callable' | 'block';
  name?: string;
  ownerTypeName?: string;
  startLine: number;
  endLine: number;
  openBraceIdx: number;
  closeBraceIdx: number;
  depth: number;
}

export function parseKotlinFile(content: string, filePath: string): ParsedFile {
  const lines = content.split(/\r?\n/);
  const sanitized = sanitizeKotlinSource(content);
  const lineStarts = buildLineStarts(sanitized);

  let packageName: string | undefined;
  const imports: ImportDeclaration[] = [];
  const symbols: SymbolDefinition[] = [];
  const variables: VariableDeclaration[] = [];

  // 1. Parse package and import declarations
  const sanitizedLines = sanitized.split(/\r?\n/);
  for (let i = 0; i < sanitizedLines.length; i++) {
    const trimmed = sanitizedLines[i].trim();
    if (!trimmed) continue;

    if (!packageName) {
      const pkgMatch = trimmed.match(/^package\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;?$/);
      if (pkgMatch) {
        packageName = pkgMatch[1];
        continue;
      }
    }

    const impMatch = trimmed.match(
      /^import\s+([A-Za-z_][A-Za-z0-9_.]*(?:\.\*)?)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*;?$/,
    );
    if (impMatch) {
      const importedPath = impMatch[1];
      const alias = impMatch[2];
      const isWildcard = importedPath.endsWith('.*');
      const cleanPath = isWildcard ? importedPath.slice(0, -2) : importedPath;
      const lastDot = cleanPath.lastIndexOf('.');
      const pkg = lastDot !== -1 ? cleanPath.slice(0, lastDot) : '';
      const leaf = lastDot !== -1 ? cleanPath.slice(lastDot + 1) : cleanPath;

      imports.push({
        raw: lines[i].trim(),
        importedPath,
        packageName: isWildcard ? cleanPath : pkg,
        typeName: isWildcard ? '*' : leaf,
        alias,
        isStatic: false,
        isWildcard,
        line: i + 1,
      });
    }
  }

  // 2. Precompute brace scopes by scanning `{` and `}`
  const scopes: BraceScope[] = [];
  const braceStack: Array<{ openIdx: number; depth: number }> = [];
  const bracePairs = new Map<number, number>();
  for (let i = 0; i < sanitized.length; i++) {
    if (sanitized[i] === '{') {
      braceStack.push({ openIdx: i, depth: braceStack.length + 1 });
    } else if (sanitized[i] === '}') {
      const top = braceStack.pop();
      if (top) {
        bracePairs.set(top.openIdx, i);
      }
    }
  }

  const findEnclosingScope = (offset: number): BraceScope | undefined => {
    let best: BraceScope | undefined;
    for (const s of scopes) {
      if (s.openBraceIdx < offset && offset < s.closeBraceIdx) {
        if (!best || s.openBraceIdx > best.openBraceIdx) {
          best = s;
        }
      }
    }
    return best;
  };

  const findEnclosingTypeScope = (offset: number): BraceScope | undefined => {
    let best: BraceScope | undefined;
    for (const s of scopes) {
      if ((s.kind === 'type' || s.kind === 'companion') && s.openBraceIdx < offset && offset < s.closeBraceIdx) {
        if (!best || s.openBraceIdx > best.openBraceIdx) {
          best = s;
        }
      }
    }
    return best;
  };

  // 3. Parse type declarations (`class`, `interface`, `object`, `companion object`)
  const typeRegex =
    /(?:^|[\n;{])\s*(?:(?:@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?|\b(?:public|private|protected|internal|abstract|open|final|sealed|data|enum|annotation|value|inline|inner|expect|actual|external|fun|companion)\b)\s+)*\b(class|interface|object)\b(?:\s+([A-Za-z_][A-Za-z0-9_]*))?/g;

  let match: RegExpExecArray | null;
  while ((match = typeRegex.exec(sanitized)) !== null) {
    const fullMatch = match[0];
    const keyword = match[1];
    const isCompanion = /\bcompanion\b/.test(fullMatch) && keyword === 'object';
    const name = match[2];

    if (!isCompanion && (!name || KOTLIN_KEYWORDS.has(name))) {
      continue;
    }

    const kwIdx = match.index + fullMatch.lastIndexOf(keyword);
    const declLine = offsetToLine(lineStarts, kwIdx);

    // Scan forward from end of match to find optional `<...>`, primary ctor `(...)`, `: superTypes`, and `{`
    let cursor = match.index + fullMatch.length;
    let primaryCtorParams: ParsedKotlinParam[] = [];
    let primaryCtorParamStartOffset = 0;

    // Skip whitespace & type params `<...>`
    while (cursor < sanitized.length && /\s/.test(sanitized[cursor])) cursor++;
    if (sanitized[cursor] === '<') {
      const closeAngle = findMatchingDelimiter(sanitized, cursor, '<', '>');
      if (closeAngle !== -1) cursor = closeAngle + 1;
    }

    // Skip optional annotations / `constructor` keyword before primary constructor `(`
    while (cursor < sanitized.length) {
      while (cursor < sanitized.length && /\s/.test(sanitized[cursor])) cursor++;
      const rest = sanitized.slice(cursor);
      const modMatch = rest.match(/^(?:@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?|(?:public|private|protected|internal|constructor)\b)/);
      if (modMatch) {
        cursor += modMatch[0].length;
        continue;
      }
      break;
    }

    if (sanitized[cursor] === '(') {
      const closeParen = findMatchingDelimiter(sanitized, cursor, '(', ')');
      if (closeParen !== -1) {
        primaryCtorParamStartOffset = cursor + 1;
        primaryCtorParams = parseKotlinParameters(sanitized.slice(cursor + 1, closeParen));
        cursor = closeParen + 1;
      }
    }

    // Find supertype clause `:` up to `{` or statement end (newline without continuation)
    let superTypes: string[] = [];
    let openBraceIdx = -1;
    const headerStart = cursor;
    let parenD = 0;
    let angleD = 0;

    while (cursor < sanitized.length) {
      const ch = sanitized[cursor];
      if (ch === '(') parenD++;
      else if (ch === ')') parenD = Math.max(0, parenD - 1);
      else if (ch === '<') angleD++;
      else if (ch === '>') angleD = Math.max(0, angleD - 1);
      else if (ch === '{' && parenD === 0 && angleD === 0) {
        openBraceIdx = cursor;
        break;
      } else if (ch === '\n' && parenD === 0 && angleD === 0) {
        // Check if next non-space char continues the header (`:`, `,`, `{`, `where`)
        let look = cursor + 1;
        while (look < sanitized.length && (sanitized[look] === ' ' || sanitized[look] === '\t')) look++;
        const nextChar = sanitized[look] ?? '';
        const nextWord = sanitized.slice(look, look + 6);
        if (nextChar !== ':' && nextChar !== ',' && nextChar !== '{' && !nextWord.startsWith('where')) {
          break;
        }
      }
      cursor++;
    }

    const headerTail = sanitized.slice(headerStart, openBraceIdx !== -1 ? openBraceIdx : cursor);
    const colonIdx = headerTail.indexOf(':');
    if (colonIdx !== -1) {
      superTypes = extractKotlinSuperTypes(headerTail.slice(colonIdx + 1));
    }

    const closeBraceIdx = openBraceIdx !== -1 ? bracePairs.get(openBraceIdx) ?? -1 : -1;
    const endLine = closeBraceIdx !== -1 ? offsetToLine(lineStarts, closeBraceIdx) : declLine;

    const parentScope = findEnclosingTypeScope(kwIdx);
    const parentTypeName = parentScope?.ownerTypeName ?? parentScope?.name;

    if (isCompanion) {
      if (openBraceIdx !== -1 && closeBraceIdx !== -1) {
        scopes.push({
          kind: 'companion',
          name: name ?? 'Companion',
          ownerTypeName: parentTypeName,
          startLine: declLine,
          endLine,
          openBraceIdx,
          closeBraceIdx,
          depth: scopes.length + 1,
        });
      }
      continue;
    }

    let kind: SymbolKind = 'class';
    if (keyword === 'interface') {
      kind = 'interface';
    } else if (keyword === 'object') {
      kind = 'object';
    } else if (/\benum\b/.test(fullMatch)) {
      kind = 'enum';
    } else if (/\bannotation\b/.test(fullMatch)) {
      kind = 'annotation';
    }

    symbols.push({
      name: name!,
      kind,
      line: declLine,
      endLine,
      parentType: parentTypeName,
      superTypes: superTypes.length > 0 ? superTypes : undefined,
    });

    if (openBraceIdx !== -1 && closeBraceIdx !== -1) {
      scopes.push({
        kind: 'type',
        name: name!,
        ownerTypeName: name!,
        startLine: declLine,
        endLine,
        openBraceIdx,
        closeBraceIdx,
        depth: scopes.length + 1,
      });
    }

    // Record primary constructor params as properties (if val/var) and scoped variables
    for (const p of primaryCtorParams) {
      const pLine = offsetToLine(lineStarts, primaryCtorParamStartOffset + p.lineOffset);
      if (p.isProperty) {
        symbols.push({
          name: p.name,
          kind: 'field',
          line: pLine,
          parentType: name!,
          typeName: p.typeName,
        });
      }
      variables.push({
        name: p.name,
        typeName: p.typeName,
        line: pLine,
        scopeStartLine: declLine,
        scopeEndLine: endLine,
      });
    }
  }

  // 4. Parse `typealias` declarations
  const typealiasRegex = /(?:^|[\n;{])\s*(?:(?:public|private|protected|internal|actual|expect)\s+)*\btypealias\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  while ((match = typealiasRegex.exec(sanitized)) !== null) {
    const name = match[1];
    if (KOTLIN_KEYWORDS.has(name)) continue;
    const nameOffset = match.index + match[0].lastIndexOf(name);
    const parentScope = findEnclosingTypeScope(nameOffset);
    symbols.push({
      name,
      kind: 'type',
      line: offsetToLine(lineStarts, nameOffset),
      parentType: parentScope?.ownerTypeName ?? parentScope?.name,
    });
  }

  // 5. Parse secondary constructors: `constructor(...)`
  const secondaryCtorRegex = /(?:^|[\n;{])\s*(?:(?:public|private|protected|internal)\s+)*\bconstructor\s*\(/g;
  while ((match = secondaryCtorRegex.exec(sanitized)) !== null) {
    const ctorIdx = match.index + match[0].lastIndexOf('constructor');
    const parentScope = findEnclosingTypeScope(ctorIdx);
    if (!parentScope || !parentScope.ownerTypeName) continue;

    const openParen = match.index + match[0].lastIndexOf('(');
    const closeParen = findMatchingDelimiter(sanitized, openParen, '(', ')');
    if (closeParen === -1) continue;

    const declLine = offsetToLine(lineStarts, ctorIdx);
    const parsedParams = parseKotlinParameters(sanitized.slice(openParen + 1, closeParen));

    // Find optional body `{ ... }`
    let cursor = closeParen + 1;
    let openBraceIdx = -1;
    while (cursor < sanitized.length && sanitized[cursor] !== '\n' && sanitized[cursor] !== '{') {
      cursor++;
    }
    if (sanitized[cursor] === '{') {
      openBraceIdx = cursor;
    }
    const closeBraceIdx = openBraceIdx !== -1 ? bracePairs.get(openBraceIdx) ?? -1 : -1;
    const endLine = closeBraceIdx !== -1 ? offsetToLine(lineStarts, closeBraceIdx) : declLine;

    const paramVars: VariableDeclaration[] = parsedParams.map((p) => ({
      name: p.name,
      typeName: p.typeName,
      line: offsetToLine(lineStarts, openParen + 1 + p.lineOffset),
      scopeStartLine: declLine,
      scopeEndLine: endLine,
    }));

    symbols.push({
      name: parentScope.ownerTypeName,
      kind: 'constructor',
      line: declLine,
      endLine,
      parentType: parentScope.ownerTypeName,
      parameters: paramVars,
    });

    variables.push(...paramVars);

    if (openBraceIdx !== -1 && closeBraceIdx !== -1) {
      scopes.push({
        kind: 'callable',
        name: parentScope.ownerTypeName,
        ownerTypeName: parentScope.ownerTypeName,
        startLine: declLine,
        endLine,
        openBraceIdx,
        closeBraceIdx,
        depth: scopes.length + 1,
      });
    }
  }

  // 6. Parse functions and methods (`fun ...`)
  const funRegex =
    /(?:^|[\n;{])\s*(?:(?:@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?|\b(?:public|private|protected|internal|override|open|final|abstract|suspend|inline|tailrec|operator|infix|external|expect|actual)\b)\s+)*\bfun\b\s*(?:<[^<>]*>\s*)?(?:([A-Za-z_][A-Za-z0-9_.]*(?:<[^<>]*>)?\??)\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;

  while ((match = funRegex.exec(sanitized)) !== null) {
    const fnName = match[2];
    if (!fnName || KOTLIN_KEYWORDS.has(fnName)) continue;

    const nameOffset = match.index + match[0].lastIndexOf(fnName);
    const declLine = offsetToLine(lineStarts, nameOffset);
    const openParen = match.index + match[0].lastIndexOf('(');
    const closeParen = findMatchingDelimiter(sanitized, openParen, '(', ')');
    if (closeParen === -1) continue;

    const enclosing = findEnclosingScope(nameOffset);
    // Skip local functions nested inside another callable if desired, or still record them
    const parentTypeScope =
      enclosing && (enclosing.kind === 'type' || enclosing.kind === 'companion')
        ? enclosing
        : undefined;

    // Scan forward for return type and body `{` or `=`
    let cursor = closeParen + 1;
    let openBraceIdx = -1;
    let returnType = '';
    const afterParenStart = cursor;

    let parenD = 0;
    let angleD = 0;
    while (cursor < sanitized.length) {
      const ch = sanitized[cursor];
      if (ch === '(') parenD++;
      else if (ch === ')') parenD = Math.max(0, parenD - 1);
      else if (ch === '<') angleD++;
      else if (ch === '>') angleD = Math.max(0, angleD - 1);
      else if (ch === '{' && parenD === 0 && angleD === 0) {
        openBraceIdx = cursor;
        break;
      } else if (ch === '=' && parenD === 0 && angleD === 0) {
        break;
      } else if (ch === '\n' && parenD === 0 && angleD === 0) {
        // Abstract/interface method without body
        const slice = sanitized.slice(afterParenStart, cursor).trim();
        if (slice && !slice.endsWith(':')) {
          break;
        }
      }
      cursor++;
    }

    const retSlice = sanitized.slice(afterParenStart, openBraceIdx !== -1 ? openBraceIdx : cursor);
    const retColon = retSlice.indexOf(':');
    if (retColon !== -1) {
      returnType = normalizeKotlinTypeName(retSlice.slice(retColon + 1));
    }

    const closeBraceIdx = openBraceIdx !== -1 ? bracePairs.get(openBraceIdx) ?? -1 : -1;
    const endLine = closeBraceIdx !== -1 ? offsetToLine(lineStarts, closeBraceIdx) : declLine;

    const parsedParams = parseKotlinParameters(sanitized.slice(openParen + 1, closeParen));
    const paramVars: VariableDeclaration[] = parsedParams.map((p) => ({
      name: p.name,
      typeName: p.typeName,
      line: offsetToLine(lineStarts, openParen + 1 + p.lineOffset),
      scopeStartLine: declLine,
      scopeEndLine: endLine,
    }));

    const isTopLevel = !parentTypeScope;
    symbols.push({
      name: fnName,
      kind: isTopLevel ? 'function' : 'method',
      line: declLine,
      endLine,
      parentType: parentTypeScope?.ownerTypeName,
      typeName: returnType || undefined,
      parameters: paramVars,
      isStatic: parentTypeScope?.kind === 'companion' ? true : undefined,
    });

    variables.push(...paramVars);

    if (openBraceIdx !== -1 && closeBraceIdx !== -1) {
      scopes.push({
        kind: 'callable',
        name: fnName,
        ownerTypeName: parentTypeScope?.ownerTypeName,
        startLine: declLine,
        endLine,
        openBraceIdx,
        closeBraceIdx,
        depth: scopes.length + 1,
      });
    }
  }

  // 7. Parse `val` / `var` properties, fields, and local variables
  const propRegex =
    /(?:^|[\n;{])\s*(?:(?:@[A-Za-z_][A-Za-z0-9_.]*(?:\([^)]*\))?|\b(?:public|private|protected|internal|override|open|final|abstract|const|lateinit|expect|actual)\b)\s+)*\b(val|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*([^=\n{;]+?))?(?:\s*=\s*([^\n;]+))?(?=[\n;{]|$)/g;

  while ((match = propRegex.exec(sanitized)) !== null) {
    const varName = match[2];
    if (!varName || KOTLIN_KEYWORDS.has(varName)) continue;

    const nameOffset = match.index + match[0].indexOf(varName);
    const declLine = offsetToLine(lineStarts, nameOffset);
    const explicitType = match[3] ? normalizeKotlinTypeName(match[3]) : '';
    const inferredType = explicitType || (match[4] ? inferTypeFromKotlinInitializer(match[4]) : '');

    const enclosing = findEnclosingScope(nameOffset);

    if (!enclosing) {
      // Top-level property
      symbols.push({
        name: varName,
        kind: 'field',
        line: declLine,
        typeName: inferredType || undefined,
      });
    } else if (enclosing.kind === 'type' || enclosing.kind === 'companion') {
      // Class / object property
      symbols.push({
        name: varName,
        kind: 'field',
        line: declLine,
        parentType: enclosing.ownerTypeName,
        typeName: inferredType || undefined,
        isStatic: enclosing.kind === 'companion' ? true : undefined,
      });
    } else {
      // Local variable inside callable / block
      variables.push({
        name: varName,
        typeName: inferredType || '',
        line: declLine,
        scopeStartLine: declLine,
        scopeEndLine: enclosing.endLine,
      });
    }
  }

  return {
    filePath,
    packageName,
    imports,
    symbols,
    variables,
    lines,
  };
}

import {
  ImportDeclaration,
  ParsedFile,
  SymbolDefinition,
  SymbolKind,
  VariableDeclaration,
} from '../../core/types';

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

const CONTROL_FLOW_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'throw', 'new',
  'typeof', 'void', 'delete', 'await', 'yield', 'case', 'else', 'do', 'try',
  'finally', 'super', 'this', 'function', 'class', 'import', 'export',
]);

/**
 * Strips `//` and `/* ... *\/` comments while keeping string/template literals
 * and all newline characters intact. Useful for parsing `import` / `require` paths.
 */
function stripJsTsCommentsOnly(source: string): string {
  const chars = Array.from(source);
  const len = chars.length;
  let i = 0;

  while (i < len) {
    const ch = chars[i];
    const next = i + 1 < len ? chars[i + 1] : '';

    if (ch === '/' && next === '/') {
      while (i < len && chars[i] !== '\n') {
        chars[i] = ' ';
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < len && !(chars[i] === '*' && i + 1 < len && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') chars[i] = ' ';
        i++;
      }
      if (i < len) {
        chars[i] = ' ';
        if (i + 1 < len) chars[i + 1] = ' ';
        i += 2;
      }
      continue;
    }

    // Skip over strings so `//` inside URLs/strings isn't treated as a comment
    if (ch === '"' || ch === '\'' || ch === '`') {
      const quote = ch;
      i++;
      while (i < len && chars[i] !== quote) {
        if (chars[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (quote !== '`' && chars[i] === '\n') {
          break;
        }
        i++;
      }
      if (i < len && chars[i] === quote) {
        i++;
      }
      continue;
    }

    i++;
  }

  return chars.join('');
}

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'yield', 'await', 'else', 'do',
]);

function canPrecedingTokenStartRegex(chars: string[], slashIdx: number): boolean {
  let j = slashIdx - 1;
  while (j >= 0 && /\s/.test(chars[j])) {
    j--;
  }
  if (j < 0) return true;
  const prev = chars[j];
  if ('([{:;,=!&|?~^+-*%<>'.includes(prev)) {
    return true;
  }
  if (/[A-Za-z_$]/.test(prev)) {
    let k = j;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(chars[k])) {
      k--;
    }
    const word = chars.slice(k + 1, j + 1).join('');
    return REGEX_PREV_KEYWORDS.has(word);
  }
  return false;
}

/**
 * Replaces JS/TS comments, strings, template literals, and regex literals with
 * spaces while preserving all newline characters (`\n`) so line numbers and
 * column offsets remain identical to the original source.
 */
export function sanitizeJsTsSource(source: string): string {
  const chars = Array.from(source);
  const len = chars.length;
  let i = 0;

  while (i < len) {
    const ch = chars[i];
    const next = i + 1 < len ? chars[i + 1] : '';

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
        if (chars[i] !== '\n') chars[i] = ' ';
        i++;
      }
      if (i < len) {
        chars[i] = ' ';
        if (i + 1 < len) chars[i + 1] = ' ';
        i += 2;
      }
      continue;
    }

    // String literal "..." or '...'
    if (ch === '"' || ch === '\'') {
      const quote = ch;
      i++;
      while (i < len && chars[i] !== quote && chars[i] !== '\n') {
        if (chars[i] === '\\' && i + 1 < len) {
          chars[i] = ' ';
          if (chars[i + 1] !== '\n') chars[i + 1] = ' ';
          i += 2;
          continue;
        }
        chars[i] = ' ';
        i++;
      }
      if (i < len && chars[i] === quote) {
        i++;
      }
      continue;
    }

    // Template literal `...` (blank out content so `{` / `}` inside template strings don't break brace pairing)
    if (ch === '`') {
      i++;
      while (i < len && chars[i] !== '`') {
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
      if (i < len && chars[i] === '`') {
        i++;
      }
      continue;
    }

    // Regex literal /.../
    if (ch === '/' && next !== '/' && next !== '*' && canPrecedingTokenStartRegex(chars, i)) {
      let j = i + 1;
      let inCharClass = false;
      let foundEnd = false;
      while (j < len && chars[j] !== '\n') {
        if (chars[j] === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (chars[j] === '[') {
          inCharClass = true;
        } else if (chars[j] === ']') {
          inCharClass = false;
        } else if (chars[j] === '/' && !inCharClass) {
          foundEnd = true;
          break;
        }
        j++;
      }
      if (foundEnd) {
        for (let k = i + 1; k < j; k++) {
          if (chars[k] !== '\n') chars[k] = ' ';
        }
        i = j + 1;
        while (i < len && /[a-z]/.test(chars[i])) {
          i++;
        }
        continue;
      }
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

function normalizeTsTypeName(rawType: string): string {
  let cleaned = rawType.trim();
  if (!cleaned) return '';

  // For union types like `UserService | null | undefined`, pick the first non-nullish type
  const unionParts = cleaned.split('|').map((p) => p.trim()).filter(Boolean);
  for (const part of unionParts) {
    if (part === 'null' || part === 'undefined' || part === 'void' || part === 'never') {
      continue;
    }
    cleaned = part;
    break;
  }

  // Strip generics iteratively
  let prev = '';
  while (prev !== cleaned) {
    prev = cleaned;
    cleaned = cleaned.replace(/<[^<>]*>/g, '');
  }
  cleaned = cleaned.replace(/\[\]/g, '').replace(/\breadonly\b/g, '').trim();

  const match = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$.]*)/);
  if (!match) return '';
  const typeId = match[1];
  if (JSTS_KEYWORDS.has(typeId)) return '';
  return typeId;
}

function inferTypeFromJsTsInitializer(initExpr: string): string {
  const trimmed = initExpr.trim();
  if (!trimmed) return '';
  // `new UserService(...)` or `new UserService<T>(...)`
  const newMatch = trimmed.match(/^(?:await\s+)?new\s+([A-Za-z_$][A-Za-z0-9_$.]*)/);
  if (newMatch && !JSTS_KEYWORDS.has(newMatch[1])) {
    return newMatch[1];
  }
  // `expr as UserService`
  const asMatch = trimmed.match(/\bas\s+([A-Za-z_$][A-Za-z0-9_$.]*)(?:\s*<[^<>]*>)?\s*$/);
  if (asMatch && !JSTS_KEYWORDS.has(asMatch[1])) {
    return asMatch[1];
  }
  return '';
}

interface ParsedJsTsParam {
  name: string;
  typeName: string;
  isParameterProperty: boolean;
  lineOffset: number;
}

function parseJsTsParameters(paramListText: string): ParsedJsTsParam[] {
  const results: ParsedJsTsParam[] = [];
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
    let bracket = 0;
    for (let i = 0; i < rawPart.length; i++) {
      const ch = rawPart[i];
      if (ch === '(') paren++;
      else if (ch === ')') paren = Math.max(0, paren - 1);
      else if (ch === '<') angle++;
      else if (ch === '>') angle = Math.max(0, angle - 1);
      else if (ch === '{') brace++;
      else if (ch === '}') brace = Math.max(0, brace - 1);
      else if (ch === '[') bracket++;
      else if (ch === ']') bracket = Math.max(0, bracket - 1);
      else if (
        ch === '=' &&
        rawPart[i + 1] !== '>' &&
        paren === 0 &&
        angle === 0 &&
        brace === 0 &&
        bracket === 0
      ) {
        partNoDefault = rawPart.slice(0, i);
        break;
      }
    }

    const trimmed = partNoDefault.trim();
    if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[')) {
      continue;
    }

    const isParameterProperty = /\b(public|private|protected|readonly)\b/.test(trimmed);
    const colonIdx = trimmed.indexOf(':');
    const lhs = (colonIdx !== -1 ? trimmed.slice(0, colonIdx) : trimmed).replace(/\?$/, '').trim();
    const rhs = colonIdx !== -1 ? trimmed.slice(colonIdx + 1).trim() : '';

    const nameMatch = lhs.match(/(?:\.\.\.)?([A-Za-z_$][A-Za-z0-9_$]*)\s*$/);
    if (!nameMatch) continue;
    const name = nameMatch[1];
    if (JSTS_KEYWORDS.has(name)) continue;

    const typeName = rhs ? normalizeTsTypeName(rhs) : '';
    const nameIdx = rawPart.indexOf(name);
    results.push({
      name,
      typeName,
      isParameterProperty,
      lineOffset: baseOffset + (nameIdx >= 0 ? nameIdx : 0),
    });
  }

  return results;
}

function extractJsTsSuperTypes(headerText: string): string[] {
  const superTypes: string[] = [];
  // Strip generics iteratively
  let clean = headerText;
  let prev = '';
  while (prev !== clean) {
    prev = clean;
    clean = clean.replace(/<[^<>]*>/g, '');
  }

  const clauseMatch = clean.match(/\b(?:extends|implements)\b([\s\S]*)$/);
  if (!clauseMatch) return superTypes;

  const normalized = clauseMatch[1].replace(/\b(extends|implements)\b/g, ',');
  for (const part of normalized.split(',')) {
    const t = normalizeTsTypeName(part);
    if (t) {
      const simple = t.includes('.') ? t.split('.').pop()! : t;
      if (simple && !JSTS_KEYWORDS.has(simple) && !superTypes.includes(simple)) {
        superTypes.push(simple);
      }
    }
  }

  return superTypes;
}

function moduleLeafName(specifier: string): string {
  const cleaned = specifier.replace(/\/+$/, '');
  const seg = cleaned.split('/').pop() ?? cleaned;
  return seg.replace(/\.(?:[cm]?[jt]sx?)$/i, '');
}

function parseJsTsImports(sourceWithoutComments: string, lineStarts: number[]): ImportDeclaration[] {
  const imports: ImportDeclaration[] = [];

  // 1. ES module `import ... from '...'` and `export ... from '...'`
  const esmFromRegex =
    /(?:^|[\n;])\s*(import|export)\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?/g;

  let match: RegExpExecArray | null;
  while ((match = esmFromRegex.exec(sourceWithoutComments)) !== null) {
    const keyword = match[1];
    const clause = match[2].trim();
    const specifier = match[3].trim();
    if (!specifier) continue;

    const kwOffset = match.index + match[0].indexOf(keyword);
    const startLine = offsetToLine(lineStarts, kwOffset);
    const endLine = offsetToLine(lineStarts, match.index + match[0].length - 1);
    const raw = match[0].trim();

    // Namespace: `* as ns` or `export * from '...'`
    const nsMatch = clause.match(/^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
    if (nsMatch) {
      imports.push({
        raw,
        importedPath: specifier,
        packageName: '',
        typeName: nsMatch[1],
        alias: nsMatch[1],
        isNamespace: true,
        isStatic: false,
        isWildcard: true,
        line: startLine,
        endLine,
      });
      continue;
    }

    if (clause === '*') {
      imports.push({
        raw,
        importedPath: specifier,
        packageName: '',
        typeName: '*',
        isStatic: false,
        isWildcard: true,
        line: startLine,
        endLine,
      });
      continue;
    }

    // Extract optional default import before `{ ... }` or standalone
    const braceStart = clause.indexOf('{');
    const braceEnd = clause.lastIndexOf('}');

    const defaultPart = (braceStart !== -1 ? clause.slice(0, braceStart) : clause)
      .replace(/,\s*$/, '')
      .trim();

    if (defaultPart && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(defaultPart)) {
      imports.push({
        raw,
        importedPath: specifier,
        packageName: '',
        typeName: defaultPart,
        isDefault: true,
        isStatic: false,
        isWildcard: false,
        line: startLine,
        endLine,
      });
    }

    // Check `Default, * as ns`
    if (braceStart === -1 && defaultPart.includes('*')) {
      const mixedNs = clause.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      if (mixedNs) {
        imports.push({
          raw,
          importedPath: specifier,
          packageName: '',
          typeName: mixedNs[1],
          isDefault: true,
          isStatic: false,
          isWildcard: false,
          line: startLine,
          endLine,
        });
        imports.push({
          raw,
          importedPath: specifier,
          packageName: '',
          typeName: mixedNs[2],
          alias: mixedNs[2],
          isNamespace: true,
          isStatic: false,
          isWildcard: true,
          line: startLine,
          endLine,
        });
      }
    }

    // Extract named bindings inside `{ ... }`
    if (braceStart !== -1 && braceEnd > braceStart) {
      const inner = clause.slice(braceStart + 1, braceEnd);
      for (const rawItem of inner.split(',')) {
        const item = rawItem.replace(/^\s*type\s+/, '').trim();
        if (!item) continue;
        const asMatch = item.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
        if (asMatch) {
          const original = asMatch[1];
          const local = asMatch[2];
          imports.push({
            raw,
            importedPath: specifier,
            packageName: '',
            typeName: original,
            memberName: original,
            alias: local,
            isStatic: false,
            isWildcard: false,
            line: startLine,
            endLine,
          });
        } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item)) {
          imports.push({
            raw,
            importedPath: specifier,
            packageName: '',
            typeName: item,
            memberName: item,
            isStatic: false,
            isWildcard: false,
            line: startLine,
            endLine,
          });
        }
      }
    }
  }

  // 2. Side-effect imports: `import './polyfill';`
  const sideEffectRegex = /(?:^|[\n;])\s*import\s+['"]([^'"]+)['"]\s*;?/g;
  while ((match = sideEffectRegex.exec(sourceWithoutComments)) !== null) {
    const specifier = match[1].trim();
    if (!specifier) continue;
    const line = offsetToLine(lineStarts, match.index + match[0].indexOf('import'));
    imports.push({
      raw: match[0].trim(),
      importedPath: specifier,
      packageName: '',
      typeName: moduleLeafName(specifier),
      isStatic: false,
      isWildcard: false,
      line,
    });
  }

  // 3. CommonJS `const foo = require('./path')` or `const { a, b: c } = require('./path')`
  const requireRegex =
    /(?:^|[\n;])\s*(?:const|let|var)\s+(?:(\{[^}]+\})|([A-Za-z_$][A-Za-z0-9_$]*))\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((match = requireRegex.exec(sourceWithoutComments)) !== null) {
    const destructured = match[1];
    const singleName = match[2];
    const specifier = match[3].trim();
    if (!specifier) continue;

    const startLine = offsetToLine(lineStarts, match.index + match[0].search(/\b(?:const|let|var)\b/));
    const endLine = offsetToLine(lineStarts, match.index + match[0].length - 1);
    const raw = match[0].trim();

    if (singleName) {
      imports.push({
        raw,
        importedPath: specifier,
        packageName: '',
        typeName: singleName,
        alias: singleName,
        isDefault: true,
        isNamespace: true,
        isStatic: false,
        isWildcard: false,
        line: startLine,
        endLine,
      });
    } else if (destructured) {
      const inner = destructured.slice(1, -1);
      for (const rawItem of inner.split(',')) {
        const item = rawItem.trim();
        if (!item) continue;
        const colonMatch = item.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)$/);
        if (colonMatch) {
          imports.push({
            raw,
            importedPath: specifier,
            packageName: '',
            typeName: colonMatch[1],
            memberName: colonMatch[1],
            alias: colonMatch[2],
            isStatic: false,
            isWildcard: false,
            line: startLine,
            endLine,
          });
        } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item)) {
          imports.push({
            raw,
            importedPath: specifier,
            packageName: '',
            typeName: item,
            memberName: item,
            isStatic: false,
            isWildcard: false,
            line: startLine,
            endLine,
          });
        }
      }
    }
  }

  return imports;
}

interface JsTsScope {
  kind: 'class' | 'interface' | 'enum' | 'callable';
  name: string;
  startLine: number;
  endLine: number;
  openBraceIdx: number;
  closeBraceIdx: number;
}

export function parseJsTsFile(content: string, filePath: string): ParsedFile {
  const lines = content.split(/\r?\n/);
  const commentsStripped = stripJsTsCommentsOnly(content);
  const sanitized = sanitizeJsTsSource(content);
  const lineStarts = buildLineStarts(sanitized);

  const imports = parseJsTsImports(commentsStripped, lineStarts);
  const symbols: SymbolDefinition[] = [];
  const variables: VariableDeclaration[] = [];

  // Precompute brace pairs
  const bracePairs = new Map<number, number>();
  const braceStack: number[] = [];
  for (let i = 0; i < sanitized.length; i++) {
    if (sanitized[i] === '{') {
      braceStack.push(i);
    } else if (sanitized[i] === '}') {
      const openIdx = braceStack.pop();
      if (openIdx !== undefined) {
        bracePairs.set(openIdx, i);
      }
    }
  }

  const scopes: JsTsScope[] = [];

  const findEnclosingScope = (offset: number): JsTsScope | undefined => {
    let best: JsTsScope | undefined;
    for (const s of scopes) {
      if (s.openBraceIdx < offset && offset < s.closeBraceIdx) {
        if (!best || s.openBraceIdx > best.openBraceIdx) {
          best = s;
        }
      }
    }
    return best;
  };

  // 1. Parse `class`, `interface`, `enum` declarations
  const typeRegex =
    /(?:^|[\n;{])\s*(?:(?:export|default|declare|abstract|const)\s+)*\b(class|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;

  let match: RegExpExecArray | null;
  while ((match = typeRegex.exec(sanitized)) !== null) {
    const keyword = match[1] as 'class' | 'interface' | 'enum';
    const name = match[2];
    if (!name || JSTS_KEYWORDS.has(name)) continue;

    const nameOffset = match.index + match[0].lastIndexOf(name);
    const declLine = offsetToLine(lineStarts, nameOffset);

    // Find opening `{`
    let cursor = match.index + match[0].length;
    let openBraceIdx = -1;
    let angleD = 0;
    while (cursor < sanitized.length) {
      const ch = sanitized[cursor];
      if (ch === '<') angleD++;
      else if (ch === '>') angleD = Math.max(0, angleD - 1);
      else if (ch === '{' && angleD === 0) {
        openBraceIdx = cursor;
        break;
      } else if (ch === ';' && angleD === 0) {
        break;
      }
      cursor++;
    }

    const headerText = sanitized.slice(match.index + match[0].length, openBraceIdx !== -1 ? openBraceIdx : cursor);
    const superTypes = keyword !== 'enum' ? extractJsTsSuperTypes(headerText) : [];
    const closeBraceIdx = openBraceIdx !== -1 ? bracePairs.get(openBraceIdx) ?? -1 : -1;
    const endLine = closeBraceIdx !== -1 ? offsetToLine(lineStarts, closeBraceIdx) : declLine;

    const kind: SymbolKind = keyword;
    symbols.push({
      name,
      kind,
      line: declLine,
      endLine,
      superTypes: superTypes.length > 0 ? superTypes : undefined,
    });

    if (openBraceIdx !== -1 && closeBraceIdx !== -1) {
      scopes.push({
        kind: keyword,
        name,
        startLine: declLine,
        endLine,
        openBraceIdx,
        closeBraceIdx,
      });
    }
  }

  // 2. Parse TypeScript `type Alias = ...`
  const typeAliasRegex =
    /(?:^|[\n;{])\s*(?:(?:export|declare)\s+)*\btype\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*<[^<>]*>)?\s*=/g;
  while ((match = typeAliasRegex.exec(sanitized)) !== null) {
    const name = match[1];
    if (!name || JSTS_KEYWORDS.has(name)) continue;
    const nameOffset = match.index + match[0].indexOf(name);
    symbols.push({
      name,
      kind: 'type',
      line: offsetToLine(lineStarts, nameOffset),
    });
  }

  // 3. Parse named `function` declarations
  const fnRegex =
    /(?:^|[\n;{])\s*(?:(?:export|default|declare|async)\s+)*\bfunction\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^<>]*>\s*)?\(/g;
  while ((match = fnRegex.exec(sanitized)) !== null) {
    const name = match[1];
    if (!name || JSTS_KEYWORDS.has(name)) continue;

    const nameOffset = match.index + match[0].lastIndexOf(name);
    const declLine = offsetToLine(lineStarts, nameOffset);
    const openParen = match.index + match[0].lastIndexOf('(');
    const closeParen = findMatchingDelimiter(sanitized, openParen, '(', ')');
    if (closeParen === -1) continue;

    let cursor = closeParen + 1;
    let openBraceIdx = -1;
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
      } else if (ch === ';' && parenD === 0 && angleD === 0) {
        break;
      }
      cursor++;
    }

    const closeBraceIdx = openBraceIdx !== -1 ? bracePairs.get(openBraceIdx) ?? -1 : -1;
    const endLine = closeBraceIdx !== -1 ? offsetToLine(lineStarts, closeBraceIdx) : declLine;

    const parsedParams = parseJsTsParameters(sanitized.slice(openParen + 1, closeParen));
    const paramVars: VariableDeclaration[] = parsedParams.map((p) => ({
      name: p.name,
      typeName: p.typeName,
      line: offsetToLine(lineStarts, openParen + 1 + p.lineOffset),
      scopeStartLine: declLine,
      scopeEndLine: endLine,
    }));

    symbols.push({
      name,
      kind: 'function',
      line: declLine,
      endLine,
      parameters: paramVars,
    });
    variables.push(...paramVars);

    if (openBraceIdx !== -1 && closeBraceIdx !== -1) {
      scopes.push({
        kind: 'callable',
        name,
        startLine: declLine,
        endLine,
        openBraceIdx,
        closeBraceIdx,
      });
    }
  }

  // 4. Parse class & interface members (constructors, methods, fields)
  const classAndInterfaceScopes = scopes.filter((s) => s.kind === 'class' || s.kind === 'interface');
  for (const typeScope of classAndInterfaceScopes) {
    const bodyStart = typeScope.openBraceIdx + 1;
    const bodyEnd = typeScope.closeBraceIdx;
    const body = sanitized.slice(bodyStart, bodyEnd);

    // Track brace depth inside the class/interface body so we only match direct members (depth 0)
    const isAtMemberDepth = (relOffset: number): boolean => {
      let depth = 0;
      for (let k = 0; k < relOffset; k++) {
        if (body[k] === '{') depth++;
        else if (body[k] === '}') depth = Math.max(0, depth - 1);
      }
      return depth === 0;
    };

    // 4a. Methods & constructors
    const memberMethodRegex =
      /(?:^|[\n;])\s*(?:(?:public|private|protected|static|readonly|abstract|override|async|get|set|declare)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*(?:<[^<>]*>\s*)?\(/g;

    while ((match = memberMethodRegex.exec(body)) !== null) {
      const methodName = match[1];
      if (!methodName || CONTROL_FLOW_KEYWORDS.has(methodName)) continue;

      const relNameOffset = match.index + match[0].lastIndexOf(methodName);
      if (!isAtMemberDepth(relNameOffset)) continue;

      const absNameOffset = bodyStart + relNameOffset;
      const declLine = offsetToLine(lineStarts, absNameOffset);
      const absOpenParen = bodyStart + match.index + match[0].lastIndexOf('(');
      const absCloseParen = findMatchingDelimiter(sanitized, absOpenParen, '(', ')');
      if (absCloseParen === -1 || absCloseParen > bodyEnd) continue;

      // Find body `{` or `;`
      let cursor = absCloseParen + 1;
      let openBraceIdx = -1;
      let parenD = 0;
      let angleD = 0;
      while (cursor < bodyEnd) {
        const ch = sanitized[cursor];
        if (ch === '(') parenD++;
        else if (ch === ')') parenD = Math.max(0, parenD - 1);
        else if (ch === '<') angleD++;
        else if (ch === '>') angleD = Math.max(0, angleD - 1);
        else if (ch === '{' && parenD === 0 && angleD === 0) {
          openBraceIdx = cursor;
          break;
        } else if ((ch === ';' || ch === '\n') && parenD === 0 && angleD === 0 && typeScope.kind === 'interface') {
          break;
        } else if (ch === ';' && parenD === 0 && angleD === 0) {
          break;
        }
        cursor++;
      }

      const closeBraceIdx = openBraceIdx !== -1 ? bracePairs.get(openBraceIdx) ?? -1 : -1;
      const endLine = closeBraceIdx !== -1 ? offsetToLine(lineStarts, closeBraceIdx) : declLine;

      const parsedParams = parseJsTsParameters(sanitized.slice(absOpenParen + 1, absCloseParen));
      const paramVars: VariableDeclaration[] = parsedParams.map((p) => ({
        name: p.name,
        typeName: p.typeName,
        line: offsetToLine(lineStarts, absOpenParen + 1 + p.lineOffset),
        scopeStartLine: declLine,
        scopeEndLine: endLine,
      }));

      if (methodName === 'constructor') {
        symbols.push({
          name: typeScope.name,
          kind: 'constructor',
          line: declLine,
          endLine,
          parentType: typeScope.name,
          parameters: paramVars,
        });

        // TS parameter properties (`constructor(private readonly repo: UserRepo)`)
        for (const p of parsedParams) {
          if (p.isParameterProperty) {
            symbols.push({
              name: p.name,
              kind: 'field',
              line: offsetToLine(lineStarts, absOpenParen + 1 + p.lineOffset),
              parentType: typeScope.name,
              typeName: p.typeName || undefined,
            });
          }
        }
      } else {
        const isStatic = /\bstatic\b/.test(match[0]);
        symbols.push({
          name: methodName,
          kind: 'method',
          line: declLine,
          endLine,
          parentType: typeScope.name,
          parameters: paramVars,
          isStatic: isStatic || undefined,
        });
      }

      variables.push(...paramVars);

      if (openBraceIdx !== -1 && closeBraceIdx !== -1) {
        scopes.push({
          kind: 'callable',
          name: methodName,
          startLine: declLine,
          endLine,
          openBraceIdx,
          closeBraceIdx,
        });
      }
    }

    // 4b. Class / interface fields & arrow-property methods
    const memberFieldRegex =
      /(?:^|[\n;])\s*(?:(?:public|private|protected|static|readonly|abstract|override|declare)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*[?!]?\s*(?::\s*([^=\n;]+?))?(?:\s*=\s*([^\n;]+))?(?=[\n;]|$)/g;

    while ((match = memberFieldRegex.exec(body)) !== null) {
      const fieldName = match[1];
      if (!fieldName || JSTS_KEYWORDS.has(fieldName)) continue;

      const relNameOffset = match.index + match[0].indexOf(fieldName);
      if (!isAtMemberDepth(relNameOffset)) continue;

      // Skip if this line was already parsed as a method/constructor
      const declLine = offsetToLine(lineStarts, bodyStart + relNameOffset);
      if (symbols.some((s) => s.parentType === typeScope.name && s.name === fieldName && s.line === declLine)) {
        continue;
      }

      // Skip if there is neither a type annotation nor an initializer (unless interface property)
      if (!match[2] && !match[3]) continue;

      const initExpr = match[3] ?? '';
      const isArrowMethod = /^\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]*)?=>/.test(initExpr);
      const explicitType = match[2] ? normalizeTsTypeName(match[2]) : '';
      const inferredType = explicitType || inferTypeFromJsTsInitializer(initExpr);

      symbols.push({
        name: fieldName,
        kind: isArrowMethod ? 'method' : 'field',
        line: declLine,
        parentType: typeScope.name,
        typeName: inferredType || undefined,
        isStatic: /\bstatic\b/.test(match[0]) ? true : undefined,
      });
    }
  }

  // 5. Parse `const` / `let` / `var` declarations (arrow functions, top-level constants, and local variables)
  const varDeclRegex =
    /(?:^|[\n;{])\s*(?:export\s+)?(?:declare\s+)?\b(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*([^=\n;]+?))?(?:\s*=\s*([^\n;]+))?(?=[\n;]|$)/g;

  while ((match = varDeclRegex.exec(sanitized)) !== null) {
    const varName = match[2];
    if (!varName || JSTS_KEYWORDS.has(varName)) continue;

    const nameOffset = match.index + match[0].indexOf(varName);
    const declLine = offsetToLine(lineStarts, nameOffset);
    const initExpr = match[4] ?? '';

    // Skip CommonJS `require(...)` statements (already handled in imports)
    if (/\brequire\s*\(/.test(initExpr)) continue;

    const enclosing = findEnclosingScope(nameOffset);

    // Check if it's an arrow function or function expression: `const foo = (a: A) => ...` or `const foo = function(...)`
    const arrowFnMatch = initExpr.match(
      /^\s*(?:async\s+)?(?:<[^<>]*>\s*)?\(([^)]*)\)\s*(?::\s*[^=]+)?=>/,
    );
    const fnExprMatch = initExpr.match(
      /^\s*(?:async\s+)?function\s*\*?\s*(?:[A-Za-z_$][A-Za-z0-9_$]*)?\s*\(([^)]*)\)/,
    );

    if (arrowFnMatch || fnExprMatch) {
      const paramText = (arrowFnMatch ? arrowFnMatch[1] : fnExprMatch![1]) ?? '';
      const parsedParams = parseJsTsParameters(paramText);

      // Find the function's body `{ ... }` if present on/after this line
      let openBraceIdx = -1;
      const eqIdx = sanitized.indexOf('=', nameOffset);
      if (eqIdx !== -1) {
        const searchLimit = Math.min(sanitized.length, eqIdx + initExpr.length + 40);
        const arrowIdx = sanitized.indexOf('=>', eqIdx);
        const startSearch = arrowIdx !== -1 && arrowIdx < searchLimit ? arrowIdx + 2 : eqIdx + 1;
        for (let k = startSearch; k < searchLimit; k++) {
          if (sanitized[k] === '{') {
            openBraceIdx = k;
            break;
          }
          if (sanitized[k] === ';') break;
        }
      }
      const closeBraceIdx = openBraceIdx !== -1 ? bracePairs.get(openBraceIdx) ?? -1 : -1;
      const endLine = closeBraceIdx !== -1 ? offsetToLine(lineStarts, closeBraceIdx) : declLine;

      const paramVars: VariableDeclaration[] = parsedParams.map((p) => ({
        name: p.name,
        typeName: p.typeName,
        line: declLine,
        scopeStartLine: declLine,
        scopeEndLine: endLine,
      }));

      if (!enclosing) {
        symbols.push({
          name: varName,
          kind: 'function',
          line: declLine,
          endLine,
          parameters: paramVars,
        });
      } else {
        variables.push({
          name: varName,
          typeName: 'Function',
          line: declLine,
          scopeStartLine: declLine,
          scopeEndLine: enclosing.endLine,
        });
      }

      variables.push(...paramVars);

      if (openBraceIdx !== -1 && closeBraceIdx !== -1) {
        scopes.push({
          kind: 'callable',
          name: varName,
          startLine: declLine,
          endLine,
          openBraceIdx,
          closeBraceIdx,
        });
      }
      continue;
    }

    const explicitType = match[3] ? normalizeTsTypeName(match[3]) : '';
    const inferredType = explicitType || inferTypeFromJsTsInitializer(initExpr);

    if (!enclosing) {
      symbols.push({
        name: varName,
        kind: 'field',
        line: declLine,
        typeName: inferredType || undefined,
      });
    } else if (enclosing.kind === 'callable') {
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
    imports,
    symbols,
    variables,
    lines,
  };
}

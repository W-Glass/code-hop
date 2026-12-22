import {
  ImportDeclaration,
  ParsedFile,
  SymbolDefinition,
  SymbolKind,
  VariableDeclaration,
} from '../../core/types';

/**
 * Replaces comments (`#...`) and string literals (`'...'`, `"..."`, `'''...'''`, `"""..."""`)
 * with spaces while preserving line breaks (`\n`) and character positions so line numbers
 * remain exact.
 */
export function sanitizePythonSource(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;

  const isStringPrefix = (idx: number): number => {
    // Check for 1- or 2-char string prefixes like r, f, b, u, rf, fr, rb, br (case-insensitive)
    // preceded by a non-identifier char.
    if (idx > 0 && /[A-Za-z0-9_]/.test(source[idx - 1])) {
      return 0;
    }
    const c1 = source[idx]?.toLowerCase();
    const c2 = source[idx + 1]?.toLowerCase();
    const c3 = source[idx + 2];
    if (
      (c1 === 'r' || c1 === 'f' || c1 === 'b' || c1 === 'u') &&
      (source[idx + 1] === '"' || source[idx + 1] === "'")
    ) {
      return 1;
    }
    if (
      ((c1 === 'r' && (c2 === 'f' || c2 === 'b')) ||
        ((c1 === 'f' || c1 === 'b') && c2 === 'r')) &&
      (c3 === '"' || c3 === "'")
    ) {
      return 2;
    }
    return 0;
  };

  while (i < n) {
    const ch = source[i];

    // Line comment: `# ...`
    if (ch === '#') {
      while (i < n && source[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    // String literal (optionally prefixed with r/f/b/u/rf/fr/rb/br)
    const prefixLen = isStringPrefix(i);
    const quoteIdx = i + prefixLen;
    const quoteChar = source[quoteIdx];
    if (quoteChar === '"' || quoteChar === "'") {
      // Emit spaces for prefix
      for (let p = 0; p < prefixLen; p++) {
        out.push(' ');
      }
      i = quoteIdx;

      const isTriple =
        source[i + 1] === quoteChar && source[i + 2] === quoteChar;

      if (isTriple) {
        out.push(' ', ' ', ' ');
        i += 3;
        while (i < n) {
          if (source[i] === '\\' && i + 1 < n) {
            out.push(' ');
            out.push(source[i + 1] === '\n' ? '\n' : ' ');
            i += 2;
          } else if (
            source[i] === quoteChar &&
            source[i + 1] === quoteChar &&
            source[i + 2] === quoteChar
          ) {
            out.push(' ', ' ', ' ');
            i += 3;
            break;
          } else {
            out.push(source[i] === '\n' ? '\n' : ' ');
            i++;
          }
        }
      } else {
        out.push(' ');
        i++;
        while (i < n) {
          if (source[i] === '\\' && i + 1 < n) {
            out.push(' ');
            out.push(source[i + 1] === '\n' ? '\n' : ' ');
            i += 2;
          } else if (source[i] === quoteChar) {
            out.push(' ');
            i++;
            break;
          } else if (source[i] === '\n') {
            out.push('\n');
            i++;
            break;
          } else {
            out.push(' ');
            i++;
          }
        }
      }
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

function getIndent(line: string): number {
  let indent = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') {
      indent += 1;
    } else if (line[i] === '\t') {
      indent += 4;
    } else {
      break;
    }
  }
  return indent;
}

function getDirName(filePath: string): string {
  const clean = filePath.replace(/^\/+/, '');
  const idx = clean.lastIndexOf('/');
  return idx === -1 ? '' : clean.slice(0, idx);
}

function resolveRelativeModuleDir(currentDir: string, dotCount: number, modulePart: string): string {
  const dirParts = currentDir ? currentDir.split('/').filter(Boolean) : [];
  const upCount = Math.max(0, dotCount - 1);
  const baseParts = upCount >= dirParts.length ? [] : dirParts.slice(0, dirParts.length - upCount);
  const modParts = modulePart ? modulePart.split('.').filter(Boolean) : [];
  return [...baseParts, ...modParts].join('/');
}

function splitTopLevel(input: string, delimiter = ','): string[] {
  const parts: string[] = [];
  let current = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);

    if (
      ch === delimiter &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0
    ) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) {
    parts.push(current);
  }
  return parts;
}

/**
 * Extracts a clean primary type name from a Python type annotation, unwrapping
 * common typing wrappers like `Optional[T]`, `T | None`, `Annotated[T, ...]`,
 * `Final[T]`, `ClassVar[T]`, `list[T]`, etc.
 */
function cleanTypeAnnotation(rawType: string): string | null {
  let t = rawType.trim();
  if (!t) return null;

  // Strip surrounding parens
  while (t.startsWith('(') && t.endsWith(')')) {
    t = t.slice(1, -1).trim();
  }

  // Handle union types like `User | None` or `None | User`
  if (t.includes('|')) {
    const unionParts = splitTopLevel(t, '|')
      .map((p) => p.trim())
      .filter((p) => p && p !== 'None');
    if (unionParts.length > 0) {
      t = unionParts[0];
    }
  }

  // Unwrap Optional[T], Annotated[T, ...], Final[T], ClassVar[T], Union[T, None]
  const wrapperMatch = t.match(
    /^(?:typing\.)?(Optional|Annotated|Final|ClassVar|Union)\s*\[([\s\S]+)\]$/,
  );
  if (wrapperMatch) {
    const innerParts = splitTopLevel(wrapperMatch[2], ',')
      .map((p) => p.trim())
      .filter((p) => p && p !== 'None');
    if (innerParts.length > 0) {
      return cleanTypeAnnotation(innerParts[0]);
    }
  }

  // Strip generic args: `Repository[User]` -> `Repository`
  const bracketIdx = t.indexOf('[');
  if (bracketIdx !== -1) {
    t = t.slice(0, bracketIdx).trim();
  }

  // Match dotted or simple identifier
  const match = t.match(/^([A-Za-z_][A-Za-z0-9_.]*)$/);
  if (!match) return null;
  const ident = match[1];
  if (ident === 'None' || ident === 'Any' || ident === 'Self') return null;
  return ident;
}

/**
 * Finds the end line (1-based) of a Python indented block starting at `headerLineIdx` (0-based).
 * Also returns `headerEndIdx` (0-based) for multi-line `def`/`class` headers.
 */
function findHeaderAndBlockEnd(
  sanitizedLines: string[],
  headerLineIdx: number,
  headerIndent: number,
): { headerEndIdx: number; headerText: string; blockEndLine: number } {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let headerEndIdx = headerLineIdx;
  const headerChunks: string[] = [];

  for (let i = headerLineIdx; i < sanitizedLines.length; i++) {
    const line = sanitizedLines[i];
    headerChunks.push(line);

    let colonOutsideIdx = -1;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (
        ch === ':' &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0
      ) {
        colonOutsideIdx = j;
      }
    }

    headerEndIdx = i;
    if (colonOutsideIdx !== -1 && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      // Check for single-line suite after `:` (e.g., `class Empty: pass`)
      const afterColon = line.slice(colonOutsideIdx + 1).trim();
      if (afterColon.length > 0) {
        return {
          headerEndIdx,
          headerText: headerChunks.join('\n'),
          blockEndLine: headerEndIdx + 1,
        };
      }
      break;
    }

    // Safety cap for malformed headers
    if (i - headerLineIdx > 30) {
      break;
    }
  }

  // Scan indented body lines
  let lastBodyLineIdx = headerEndIdx;
  let openDelims = 0;

  for (let i = headerEndIdx + 1; i < sanitizedLines.length; i++) {
    const line = sanitizedLines[i];
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      continue;
    }

    if (openDelims === 0) {
      const indent = getIndent(line);
      if (indent <= headerIndent) {
        break;
      }
    }

    lastBodyLineIdx = i;

    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '(' || ch === '[' || ch === '{') openDelims++;
      else if (ch === ')' || ch === ']' || ch === '}') openDelims = Math.max(0, openDelims - 1);
    }
  }

  return {
    headerEndIdx,
    headerText: headerChunks.join('\n'),
    blockEndLine: lastBodyLineIdx + 1,
  };
}

function parsePythonImports(
  sanitizedLines: string[],
  rawLines: string[],
  currentDir: string,
): ImportDeclaration[] {
  const imports: ImportDeclaration[] = [];

  for (let i = 0; i < sanitizedLines.length; i++) {
    const trimmed = sanitizedLines[i].trim();
    if (!trimmed.startsWith('import ') && !trimmed.startsWith('from ')) {
      continue;
    }

    // Collect full multi-line import statement (parenthesized or `\`-continued)
    const startLine = i + 1;
    let endIdx = i;
    let combined = trimmed;
    let parenDepth = 0;

    const countParens = (text: string) => {
      for (let k = 0; k < text.length; k++) {
        if (text[k] === '(') parenDepth++;
        else if (text[k] === ')') parenDepth = Math.max(0, parenDepth - 1);
      }
    };

    countParens(trimmed);

    while (
      endIdx + 1 < sanitizedLines.length &&
      (parenDepth > 0 || combined.endsWith('\\'))
    ) {
      if (combined.endsWith('\\')) {
        combined = combined.slice(0, -1).trimEnd();
      }
      endIdx++;
      const nextLine = sanitizedLines[endIdx].trim();
      countParens(nextLine);
      combined += ' ' + nextLine;
      if (endIdx - i > 60) break;
    }

    const endLine = endIdx + 1;
    const rawStmt = rawLines.slice(i, endIdx + 1).join('\n').trim();

    // Case 1: `from <module> import <items>`
    const fromMatch = combined.match(/^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\s+([\s\S]+)$/);
    if (fromMatch) {
      const moduleSpec = fromMatch[1];
      let itemsPart = fromMatch[2].trim();
      if (itemsPart.startsWith('(') && itemsPart.endsWith(')')) {
        itemsPart = itemsPart.slice(1, -1).trim();
      }
      // Strip trailing semicolon or statement after semicolon
      const semiIdx = itemsPart.indexOf(';');
      if (semiIdx !== -1) {
        itemsPart = itemsPart.slice(0, semiIdx).trim();
      }

      const dotMatch = moduleSpec.match(/^(\.+)(.*)$/);
      const isRelative = Boolean(dotMatch);
      const dotCount = dotMatch ? dotMatch[1].length : 0;
      const relModulePart = dotMatch ? dotMatch[2] : '';

      const resolvedBaseDir = isRelative
        ? resolveRelativeModuleDir(currentDir, dotCount, relModulePart)
        : '';

      if (itemsPart === '*') {
        const typeName = isRelative
          ? relModulePart.split('.').filter(Boolean).pop() ?? ''
          : moduleSpec.split('.').pop() ?? moduleSpec;
        imports.push({
          raw: rawStmt,
          importedPath: `${moduleSpec}.*`,
          packageName: isRelative ? `.${resolvedBaseDir}` : moduleSpec,
          typeName,
          isStatic: false,
          isWildcard: true,
          line: startLine,
          endLine,
        });
      } else {
        const items = itemsPart.split(',').map((s) => s.trim()).filter(Boolean);
        for (const item of items) {
          const itemMatch = item.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/);
          if (!itemMatch) continue;
          const memberName = itemMatch[1];
          const alias = itemMatch[2];

          const importedPath = isRelative
            ? `${moduleSpec}${relModulePart ? '.' : ''}${memberName}`
            : `${moduleSpec}.${memberName}`;

          // For relative imports, store `.` + resolved repo-relative base path in `packageName`
          // so `resolveImportCandidatePaths` can reconstruct exact repo paths without needing `filePath`.
          const packageName = isRelative ? `.${resolvedBaseDir}` : moduleSpec;
          const typeName = isRelative
            ? relModulePart.split('.').filter(Boolean).pop() ?? memberName
            : moduleSpec.split('.').pop() ?? memberName;

          imports.push({
            raw: rawStmt,
            importedPath,
            packageName,
            typeName,
            memberName,
            alias,
            isStatic: false,
            isWildcard: false,
            line: startLine,
            endLine,
          });
        }
      }

      i = endIdx;
      continue;
    }

    // Case 2: `import <mod> [as <alias>], ...`
    const importMatch = combined.match(/^import\s+([\s\S]+)$/);
    if (importMatch) {
      let rest = importMatch[1].trim();
      const semiIdx = rest.indexOf(';');
      if (semiIdx !== -1) {
        rest = rest.slice(0, semiIdx).trim();
      }

      const items = rest.split(',').map((s) => s.trim()).filter(Boolean);
      for (const item of items) {
        const itemMatch = item.match(
          /^([A-Za-z_][A-Za-z0-9_.]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/,
        );
        if (!itemMatch) continue;
        const fullMod = itemMatch[1];
        const alias = itemMatch[2];
        const dotIdx = fullMod.lastIndexOf('.');
        const packageName = dotIdx === -1 ? '' : fullMod.slice(0, dotIdx);
        const typeName = dotIdx === -1 ? fullMod : fullMod.slice(dotIdx + 1);

        imports.push({
          raw: rawStmt,
          importedPath: fullMod,
          packageName,
          typeName,
          alias,
          isNamespace: true,
          isStatic: false,
          isWildcard: false,
          line: startLine,
          endLine,
        });
      }

      i = endIdx;
    }
  }

  return imports;
}

function parsePythonParameters(
  paramsRaw: string,
  defLine: number,
  scopeEndLine: number,
  stripSelfOrCls: boolean,
): VariableDeclaration[] {
  const result: VariableDeclaration[] = [];
  if (!paramsRaw.trim()) return result;

  const parts = splitTopLevel(paramsRaw, ',');
  for (let idx = 0; idx < parts.length; idx++) {
    let part = parts[idx].trim();
    if (!part || part === '/' || part === '*') continue;

    // Strip leading `*` or `**`
    part = part.replace(/^\*{1,2}/, '').trim();

    // Split default value `=` at top level
    const eqParts = splitTopLevel(part, '=');
    const declPart = eqParts[0].trim();

    // Split annotation `:` at top level
    const colonIdx = declPart.indexOf(':');
    const name = (colonIdx === -1 ? declPart : declPart.slice(0, colonIdx)).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;

    if (stripSelfOrCls && idx === 0 && (name === 'self' || name === 'cls')) {
      continue;
    }

    const rawType = colonIdx === -1 ? '' : declPart.slice(colonIdx + 1).trim();
    const typeName = cleanTypeAnnotation(rawType) ?? '';

    result.push({
      name,
      typeName,
      line: defLine,
      scopeStartLine: defLine,
      scopeEndLine,
    });
  }

  return result;
}

function parsePythonSuperTypes(basesRaw: string): string[] {
  if (!basesRaw.trim()) return [];
  const bases: string[] = [];
  const parts = splitTopLevel(basesRaw, ',');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    // Skip keyword arguments like `metaclass=ABCMeta`
    if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(part)) continue;

    // Strip generic subscript `[...]`
    const bracketIdx = part.indexOf('[');
    const baseExpr = (bracketIdx === -1 ? part : part.slice(0, bracketIdx)).trim();
    if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(baseExpr) && baseExpr !== 'object') {
      bases.push(baseExpr);
    }
  }
  return bases;
}

function inferConstructorRhsType(rhs: string): string | null {
  const trimmed = rhs.trim();
  const ctorMatch = trimmed.match(/^(?:await\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*\(/);
  if (!ctorMatch) return null;
  const full = ctorMatch[1];
  const lastSeg = full.split('.').pop() ?? full;
  // In Python, classes are conventionally PascalCase (e.g. `UserService()`, `models.User()`)
  if (/^[A-Z][A-Za-z0-9_]*$/.test(lastSeg)) {
    return full;
  }
  return null;
}

export function parsePythonFile(source: string, filePath: string): ParsedFile {
  const rawLines = source.split(/\r?\n/);
  const sanitized = sanitizePythonSource(source);
  const sanitizedLines = sanitized.split(/\r?\n/);
  const currentDir = getDirName(filePath);

  const imports = parsePythonImports(sanitizedLines, rawLines, currentDir);
  const symbols: SymbolDefinition[] = [];
  const variables: VariableDeclaration[] = [];

  interface ClassScope {
    name: string;
    indent: number;
    endLine: number;
    fieldNames: Set<string>;
  }

  interface FunctionScope {
    name: string;
    indent: number;
    endLine: number;
    parentClass?: ClassScope;
    paramTypes: Map<string, string>;
  }

  const classStack: ClassScope[] = [];
  const funcStack: FunctionScope[] = [];

  let pendingStaticOrClassMethod = false;

  for (let i = 0; i < sanitizedLines.length; i++) {
    const lineNum = i + 1;
    const line = sanitizedLines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      continue;
    }

    const indent = getIndent(line);

    // Pop exited class and function scopes
    while (classStack.length > 0 && classStack[classStack.length - 1].endLine < lineNum) {
      classStack.pop();
    }
    while (funcStack.length > 0 && funcStack[funcStack.length - 1].endLine < lineNum) {
      funcStack.pop();
    }

    // Track decorators (`@staticmethod`, `@classmethod`)
    if (trimmed.startsWith('@')) {
      if (/^@(?:staticmethod|classmethod)\b/.test(trimmed)) {
        pendingStaticOrClassMethod = true;
      }
      continue;
    }

    const currentClass = classStack.length > 0 ? classStack[classStack.length - 1] : undefined;
    const currentFunc = funcStack.length > 0 ? funcStack[funcStack.length - 1] : undefined;

    // 1. Class declaration: `class Foo(Base1, Base2):`
    const classStartMatch = trimmed.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (classStartMatch) {
      pendingStaticOrClassMethod = false;
      const className = classStartMatch[1];
      const { headerEndIdx, headerText, blockEndLine } = findHeaderAndBlockEnd(
        sanitizedLines,
        i,
        indent,
      );

      let superTypes: string[] | undefined;
      const basesMatch = headerText.match(
        new RegExp(`^\\s*class\\s+${className}\\s*\\(([\\s\\S]*?)\\)\\s*:`),
      );
      if (basesMatch) {
        const parsedBases = parsePythonSuperTypes(basesMatch[1]);
        if (parsedBases.length > 0) {
          superTypes = parsedBases;
        }
      }

      let kind: SymbolKind = 'class';
      if (superTypes) {
        const simpleBases = superTypes.map((s) => s.split('.').pop() ?? s);
        if (simpleBases.some((b) => b === 'Protocol')) {
          kind = 'interface';
        } else if (
          simpleBases.some(
            (b) => b === 'Enum' || b === 'IntEnum' || b === 'StrEnum' || b === 'Flag' || b === 'IntFlag',
          )
        ) {
          kind = 'enum';
        }
      }

      symbols.push({
        name: className,
        kind,
        line: lineNum,
        endLine: blockEndLine,
        parentType: currentClass?.name,
        superTypes,
      });

      classStack.push({
        name: className,
        indent,
        endLine: blockEndLine,
        fieldNames: new Set<string>(),
      });

      i = headerEndIdx;
      continue;
    }

    // 2. Function / method declaration: `[async ]def name(params) [-> RetType]:`
    const defStartMatch = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
    if (defStartMatch) {
      const isStatic = pendingStaticOrClassMethod;
      pendingStaticOrClassMethod = false;

      const funcName = defStartMatch[1];
      const { headerEndIdx, headerText, blockEndLine } = findHeaderAndBlockEnd(
        sanitizedLines,
        i,
        indent,
      );

      // Extract parameter list inside the outer `(...)` of `def name(...)`
      const defPrefixMatch = headerText.match(/(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/);
      let paramsRaw = '';
      let returnTypeName: string | undefined;

      if (defPrefixMatch && defPrefixMatch.index !== undefined) {
        const openIdx = defPrefixMatch.index + defPrefixMatch[0].length - 1;
        let depth = 0;
        let closeIdx = -1;
        for (let k = openIdx; k < headerText.length; k++) {
          if (headerText[k] === '(') depth++;
          else if (headerText[k] === ')') {
            depth--;
            if (depth === 0) {
              closeIdx = k;
              break;
            }
          }
        }
        if (closeIdx !== -1) {
          paramsRaw = headerText.slice(openIdx + 1, closeIdx);
          const afterParams = headerText.slice(closeIdx + 1);
          const retMatch = afterParams.match(/->\s*([\s\S]*?)\s*:/);
          if (retMatch) {
            returnTypeName = cleanTypeAnnotation(retMatch[1]) ?? undefined;
          }
        }
      }

      // Is this a direct method of `currentClass` (not a nested function inside a method)?
      const isDirectClassMethod =
        Boolean(currentClass) &&
        (!currentFunc || currentFunc.indent < currentClass!.indent);

      const params = parsePythonParameters(paramsRaw, lineNum, blockEndLine, isDirectClassMethod);

      const paramTypes = new Map<string, string>();
      for (const p of params) {
        if (p.typeName) {
          variables.push(p);
          paramTypes.set(p.name, p.typeName);
        }
      }

      let kind: SymbolKind = 'function';
      let parentType: string | undefined;
      if (isDirectClassMethod && currentClass) {
        parentType = currentClass.name;
        kind = funcName === '__init__' ? 'constructor' : 'method';
      }

      symbols.push({
        name: funcName,
        kind,
        line: lineNum,
        endLine: blockEndLine,
        parentType,
        typeName: returnTypeName,
        parameters: params,
        isStatic: isDirectClassMethod ? isStatic : undefined,
      });

      funcStack.push({
        name: funcName,
        indent,
        endLine: blockEndLine,
        parentClass: isDirectClassMethod ? currentClass : undefined,
        paramTypes,
      });

      i = headerEndIdx;
      continue;
    }

    pendingStaticOrClassMethod = false;

    // 3. Python 3.12+ `type Alias = ...` statement
    const typeAliasMatch = trimmed.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*=/);
    if (typeAliasMatch && !currentFunc) {
      symbols.push({
        name: typeAliasMatch[1],
        kind: 'type',
        line: lineNum,
        parentType: currentClass?.name,
      });
      continue;
    }

    // 4. `self.attr` field assignment inside a class method
    if (currentFunc?.parentClass) {
      const selfAssignMatch = trimmed.match(
        /^self\.([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([^=]+))?(?:\s*=\s*(.+))?$/,
      );
      if (selfAssignMatch && (selfAssignMatch[2] || selfAssignMatch[3])) {
        const attrName = selfAssignMatch[1];
        const rawAnnotation = selfAssignMatch[2]?.trim();
        const rhs = selfAssignMatch[3]?.trim();

        let attrType = rawAnnotation ? cleanTypeAnnotation(rawAnnotation) : null;
        if (!attrType && rhs) {
          // If assigned directly from a typed parameter (e.g. `self.repo = repo`)
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs)) {
            attrType = currentFunc.paramTypes.get(rhs) ?? null;
          } else {
            attrType = inferConstructorRhsType(rhs);
          }
        }

        if (!currentFunc.parentClass.fieldNames.has(attrName)) {
          currentFunc.parentClass.fieldNames.add(attrName);
          symbols.push({
            name: attrName,
            kind: 'field',
            line: lineNum,
            parentType: currentFunc.parentClass.name,
            typeName: attrType ?? undefined,
          });
        }
        continue;
      }
    }

    // 5. Annotated or plain variable/field assignment:
    //    `name: Type = expr`, `name: Type`, or `name = expr`
    if (
      !trimmed.startsWith('return ') &&
      !trimmed.startsWith('if ') &&
      !trimmed.startsWith('elif ') &&
      !trimmed.startsWith('while ') &&
      !trimmed.startsWith('for ') &&
      !trimmed.startsWith('assert ') &&
      !trimmed.startsWith('raise ') &&
      !trimmed.startsWith('yield ') &&
      !trimmed.startsWith('import ') &&
      !trimmed.startsWith('from ')
    ) {
      const assignMatch = trimmed.match(
        /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([^=]+?))?(?:\s*=(?!=)\s*(.+))?$/,
      );
      if (assignMatch && (assignMatch[2] || assignMatch[3])) {
        const varName = assignMatch[1];
        const rawAnnotation = assignMatch[2]?.trim();
        const rhs = assignMatch[3]?.trim();

        // `Foo: TypeAlias = ...`
        if (rawAnnotation && /^(?:typing\.)?TypeAlias$/.test(rawAnnotation) && !currentFunc) {
          symbols.push({
            name: varName,
            kind: 'type',
            line: lineNum,
            parentType: currentClass?.name,
          });
          continue;
        }

        const inferredType =
          (rawAnnotation ? cleanTypeAnnotation(rawAnnotation) : null) ??
          (rhs ? inferConstructorRhsType(rhs) : null);

        if (currentFunc) {
          // Local variable inside a function/method
          if (inferredType) {
            variables.push({
              name: varName,
              typeName: inferredType,
              line: lineNum,
              scopeStartLine: lineNum,
              scopeEndLine: currentFunc.endLine,
            });
          }
        } else if (currentClass && indent > currentClass.indent) {
          // Class-level attribute/field
          if (!currentClass.fieldNames.has(varName)) {
            currentClass.fieldNames.add(varName);
            symbols.push({
              name: varName,
              kind: 'field',
              line: lineNum,
              parentType: currentClass.name,
              typeName: inferredType ?? undefined,
            });
          }
        } else if (indent === 0) {
          // Module-level variable / constant
          symbols.push({
            name: varName,
            kind: 'field',
            line: lineNum,
            typeName: inferredType ?? undefined,
          });
          if (inferredType) {
            variables.push({
              name: varName,
              typeName: inferredType,
              line: lineNum,
              scopeStartLine: lineNum,
              scopeEndLine: rawLines.length,
            });
          }
        }
      }
    }
  }

  return {
    filePath,
    packageName: currentDir,
    imports,
    symbols,
    variables,
    lines: rawLines,
  };
}

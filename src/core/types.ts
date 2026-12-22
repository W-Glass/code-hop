export interface SourceLocation {
  host: string;
  owner: string;
  repo: string;
  ref: string;
  filePath: string;
  line?: number;
}

export type SymbolKind =
  | 'class'
  | 'interface'
  | 'enum'
  | 'record'
  | 'annotation'
  | 'object'
  | 'type'
  | 'method'
  | 'function'
  | 'constructor'
  | 'field';

export interface VariableDeclaration {
  name: string;
  typeName: string;
  line: number;
  scopeStartLine: number;
  scopeEndLine: number;
}

export interface SymbolDefinition {
  name: string;
  kind: SymbolKind;
  line: number;
  endLine?: number;
  parentType?: string;
  typeName?: string;
  parameters?: VariableDeclaration[];
  superTypes?: string[];
  isStatic?: boolean;
}

export interface ImportDeclaration {
  raw: string;
  importedPath: string;
  packageName: string;
  typeName: string;
  memberName?: string;
  alias?: string;
  isDefault?: boolean;
  isNamespace?: boolean;
  isStatic: boolean;
  isWildcard: boolean;
  line: number;
  endLine?: number;
}

export interface ParsedFile {
  filePath: string;
  packageName?: string;
  imports: ImportDeclaration[];
  symbols: SymbolDefinition[];
  variables: VariableDeclaration[];
  lines: string[];
}

export interface TokenContext {
  token: string;
  line: number;
  column: number;
  lineText: string;
  qualifier?: string;
  argCount?: number;
  isDotAccess?: boolean;
  isMethodCall: boolean;
  isImportLine: boolean;
  isPackageLine: boolean;
}

export interface NavigationTarget {
  location: SourceLocation;
  url: string;
  symbolName: string;
  symbolKind: SymbolKind | 'file';
  description: string;
  isSameFile: boolean;
}

export type FileFetcher = (location: SourceLocation) => Promise<string | null>;

export interface HostCodeSearchRequest {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}

export interface HostCodeSearchHttpResponse {
  ok: boolean;
  status: number;
  body: string;
}

export type CodeSearchExecutor = (
  request: HostCodeSearchRequest,
) => Promise<HostCodeSearchHttpResponse>;

export interface CodeSearchChunk {
  lineStart: number;
  text: string;
  matchedLines?: number[];
}

export interface CodeSearchFileMatch {
  filePath: string;
  chunks: CodeSearchChunk[];
}

export interface CodeSearchResult {
  matches: CodeSearchFileMatch[];
  authRequired?: boolean;
  rateLimited?: boolean;
  error?: string;
  searchPageUrl?: string;
}

export interface SubtypeMatch {
  name: string;
  kind: SymbolKind;
  location: SourceLocation;
  url: string;
  relation: 'extends' | 'implements';
  filePath: string;
}

export interface SubtypeSearchResult {
  targetTypeName: string;
  targetKind: SymbolKind;
  subtypes: SubtypeMatch[];
  authRequired?: boolean;
  rateLimited?: boolean;
  error?: string;
  searchPageUrl?: string;
}

export interface LanguageAnalyzer {
  readonly id: string;
  readonly extensions: string[];

  matchesFile(filePath: string): boolean;
  parseFile(content: string, filePath: string): ParsedFile;
  inferSourceRoot(filePath: string, packageName?: string): string;
  resolveImportCandidatePaths(imp: ImportDeclaration, sourceRoot: string): string[];
  resolveSamePackagePath(typeName: string, currentFilePath: string): string;
  isExternalStandardImport(imp: ImportDeclaration, currentPackage?: string): boolean;
  isLikelyProjectImport?(imp: ImportDeclaration, currentPackage?: string): boolean;
  isBuiltinType?(typeName: string): boolean;
  discoverAdditionalSourceRoots?(
    sourceRoot: string,
    fetchFile: (repoFilePath: string) => Promise<string | null>,
  ): Promise<string[]>;
  buildSubtypeSearchQueries?(symbol: SymbolDefinition): string[];
  findSubtypesInParsedFile?(
    parsedFile: ParsedFile,
    targetTypeName: string,
    targetPackage?: string,
  ): Array<{ symbol: SymbolDefinition; relation: 'extends' | 'implements' }>;
  extractTokenContext(lineText: string, column: number, lineNumber: number): TokenContext | null;
}

export interface CodeHostAdapter {
  readonly id: string;

  matchesUrl(url: string): boolean;
  parseCodePageUrl(url: string, doc?: Document): SourceLocation | null;
  buildRawFileUrl(location: SourceLocation): string;
  buildBlobUrl(location: SourceLocation): string;
  extractCodeFromDocument(doc: Document, currentFilePath?: string): string | null;
  getCodeLineSelector?(): string;
  findCodeLineElement(doc: Document, lineNumber: number): HTMLElement | null;
  scrollToLine?(doc: Document, win: Window, lineNumber: number): boolean;
  buildSearchPageUrl?(location: SourceLocation, query: string): string;
  buildCodeSearchRequest?(
    location: SourceLocation,
    query: string,
    fileExtension?: string,
  ): HostCodeSearchRequest;
  parseCodeSearchResponse?(
    status: number,
    bodyText: string,
    location: SourceLocation,
    searchPageUrl?: string,
  ): CodeSearchResult;
  findLineNumberFromTarget(target: EventTarget | null, doc: Document): {
    lineNumber: number;
    lineElement: HTMLElement;
    lineText: string;
  } | null;
}

import {
  CodeHostAdapter,
  CodeSearchExecutor,
  CodeSearchFileMatch,
  FileFetcher,
  ImportDeclaration,
  LanguageAnalyzer,
  NavigationTarget,
  ParsedFile,
  SourceLocation,
  SubtypeMatch,
  SubtypeSearchResult,
  SymbolDefinition,
  TokenContext,
} from './types';

export interface IndexManagerOptions {
  maxCachedFiles?: number;
  concurrency?: number;
  codeSearcher?: CodeSearchExecutor;
}

function isTypeSymbolKind(kind: SymbolDefinition['kind']): boolean {
  return (
    kind === 'class' ||
    kind === 'interface' ||
    kind === 'enum' ||
    kind === 'record' ||
    kind === 'annotation' ||
    kind === 'object' ||
    kind === 'type'
  );
}

function isCallableSymbolKind(kind: SymbolDefinition['kind']): boolean {
  return kind === 'method' || kind === 'function';
}

export class IndexManager {
  private readonly analyzers: LanguageAnalyzer[];
  private readonly adapters: CodeHostAdapter[];
  private readonly fetcher: FileFetcher;
  private readonly codeSearcher?: CodeSearchExecutor;
  private readonly maxCachedFiles: number;
  private readonly concurrency: number;

  /** Key: `${host}:${owner}/${repo}@${ref}:${filePath}` */
  private readonly parsedFileCache = new Map<string, ParsedFile>();
  /** Tracks files known not to exist (404) to avoid repeated network fetches */
  private readonly missingFileCache = new Set<string>();
  /** Deduplicates in-flight file fetches */
  private readonly inFlightFetches = new Map<string, Promise<ParsedFile | null>>();
  /** Maps an import line number in the current file to its resolved filePath */
  private readonly resolvedImportPaths = new Map<string, string>();
  /** Caches raw auxiliary files (such as build.gradle / pom.xml) */
  private readonly rawAuxFileCache = new Map<string, string | null>();
  /** Deduplicates in-flight auxiliary file fetches */
  private readonly inFlightAuxFetches = new Map<string, Promise<string | null>>();
  /** Caches discovered sibling module source roots per repo + analyzer + primary source root */
  private readonly additionalSourceRootsCache = new Map<string, string[]>();
  /** Deduplicates in-flight sibling module discovery */
  private readonly inFlightRootDiscovery = new Map<string, Promise<string[]>>();
  /** Remembers which source root resolved a given package name within a repo */
  private readonly packageRootHintCache = new Map<string, string>();
  /** Caches successful on-demand subtype search results per repo + file + type name */
  private readonly subtypeSearchCache = new Map<string, SubtypeSearchResult>();

  private currentLocation: SourceLocation | null = null;
  private currentParsedFile: ParsedFile | null = null;
  private currentSourceRoot = '';

  constructor(
    analyzers: LanguageAnalyzer[],
    adapters: CodeHostAdapter[],
    fetcher: FileFetcher,
    options: IndexManagerOptions = {},
  ) {
    this.analyzers = analyzers;
    this.adapters = adapters;
    this.fetcher = fetcher;
    this.codeSearcher = options.codeSearcher;
    this.maxCachedFiles = options.maxCachedFiles ?? 150;
    this.concurrency = options.concurrency ?? 3;
  }

  getAnalyzerForFile(filePath: string): LanguageAnalyzer | null {
    return this.analyzers.find((a) => a.matchesFile(filePath)) ?? null;
  }

  getAdapterForUrl(url: string): CodeHostAdapter | null {
    return this.adapters.find((a) => a.matchesUrl(url)) ?? null;
  }

  getAdapterById(hostId: string): CodeHostAdapter | null {
    return this.adapters.find((a) => a.id === hostId) ?? null;
  }

  getCurrentParsedFile(): ParsedFile | null {
    return this.currentParsedFile;
  }

  getCurrentLocation(): SourceLocation | null {
    return this.currentLocation;
  }

  getCurrentSourceRoot(): string {
    return this.currentSourceRoot;
  }

  async fetchFileContent(location: SourceLocation): Promise<string | null> {
    try {
      return await this.fetcher(location);
    } catch {
      return null;
    }
  }

  private buildRepoKey(loc: SourceLocation): string {
    return `${loc.host}:${loc.owner}/${loc.repo}@${loc.ref}`;
  }

  private buildCacheKey(loc: SourceLocation): string {
    const cleanPath = loc.filePath.replace(/^\/+/, '');
    return `${this.buildRepoKey(loc)}:${cleanPath}`;
  }

  private buildImportResolutionKey(loc: SourceLocation, imp: ImportDeclaration): string {
    return `${this.buildCacheKey(loc)}#import:${imp.importedPath}`;
  }

  private cacheParsedFile(key: string, parsed: ParsedFile): void {
    if (this.parsedFileCache.has(key)) {
      this.parsedFileCache.delete(key);
    } else if (this.parsedFileCache.size >= this.maxCachedFiles) {
      const oldestKey = this.parsedFileCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.parsedFileCache.delete(oldestKey);
      }
    }
    this.parsedFileCache.set(key, parsed);
  }

  /**
   * Parses the currently viewed file and prefetches + indexes ONLY the files
   * directly imported by this file.
   */
  async indexCurrentFile(location: SourceLocation, content: string): Promise<ParsedFile | null> {
    const analyzer = this.getAnalyzerForFile(location.filePath);
    if (!analyzer) {
      return null;
    }

    this.currentLocation = location;
    const parsed = analyzer.parseFile(content, location.filePath);
    this.currentParsedFile = parsed;
    this.currentSourceRoot = analyzer.inferSourceRoot(location.filePath, parsed.packageName);

    const key = this.buildCacheKey(location);
    this.cacheParsedFile(key, parsed);

    // Filter to likely in-project direct imports (skip JDK/third-party libraries and package wildcards)
    // Deduplicate by importedPath so multi-binding imports (e.g. `import { a, b } from './utils'`) fetch once.
    const seenImportPaths = new Set<string>();
    const directImports = parsed.imports.filter((imp) => {
      if (
        analyzer.isExternalStandardImport(imp, parsed.packageName) ||
        (imp.isWildcard && !imp.isStatic && !imp.isNamespace) ||
        (analyzer.isLikelyProjectImport && !analyzer.isLikelyProjectImport(imp, parsed.packageName))
      ) {
        return false;
      }
      if (seenImportPaths.has(imp.importedPath)) {
        return false;
      }
      seenImportPaths.add(imp.importedPath);
      return true;
    });

    // Prefetch and parse direct imports with bounded concurrency
    const queue = [...directImports];
    const workers: Promise<void>[] = [];
    const workerCount = Math.min(this.concurrency, queue.length);

    for (let i = 0; i < workerCount; i++) {
      workers.push(
        (async () => {
          while (queue.length > 0) {
            const imp = queue.shift();
            if (!imp) break;
            await this.resolveAndIndexImport(
              location,
              imp,
              analyzer,
              this.currentSourceRoot,
              parsed.packageName,
            );
          }
        })(),
      );
    }

    await Promise.all(workers);
    return parsed;
  }

  private async fetchRawAuxFile(
    baseLocation: SourceLocation,
    repoFilePath: string,
  ): Promise<string | null> {
    const cleanPath = repoFilePath.replace(/^\/+/, '');
    const targetLoc: SourceLocation = {
      ...baseLocation,
      filePath: cleanPath,
      line: undefined,
    };
    const key = this.buildCacheKey(targetLoc);

    if (this.rawAuxFileCache.has(key)) {
      return this.rawAuxFileCache.get(key) ?? null;
    }

    const existing = this.inFlightAuxFetches.get(key);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      try {
        const content = await this.fetcher(targetLoc);
        this.rawAuxFileCache.set(key, content);
        return content;
      } catch {
        this.rawAuxFileCache.set(key, null);
        return null;
      } finally {
        this.inFlightAuxFetches.delete(key);
      }
    })();

    this.inFlightAuxFetches.set(key, promise);
    return promise;
  }

  private async getAdditionalSourceRoots(
    baseLocation: SourceLocation,
    analyzer: LanguageAnalyzer,
    sourceRoot: string,
  ): Promise<string[]> {
    if (!analyzer.discoverAdditionalSourceRoots) {
      return [];
    }

    const key = `${this.buildRepoKey(baseLocation)}:${analyzer.id}:${sourceRoot}`;
    const cached = this.additionalSourceRootsCache.get(key);
    if (cached) {
      return cached;
    }

    const existing = this.inFlightRootDiscovery.get(key);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      try {
        const roots = await analyzer.discoverAdditionalSourceRoots!(sourceRoot, (repoFilePath) =>
          this.fetchRawAuxFile(baseLocation, repoFilePath),
        );
        this.additionalSourceRootsCache.set(key, roots);
        return roots;
      } catch {
        this.additionalSourceRootsCache.set(key, []);
        return [];
      } finally {
        this.inFlightRootDiscovery.delete(key);
      }
    })();

    this.inFlightRootDiscovery.set(key, promise);
    return promise;
  }

  private orderAdditionalRootsForImport(
    additionalRoots: string[],
    imp: ImportDeclaration,
  ): string[] {
    if (additionalRoots.length <= 1 || !imp.packageName) {
      return additionalRoots;
    }

    const pkgSegments = new Set(imp.packageName.toLowerCase().split('.').filter(Boolean));
    const scoreRoot = (root: string): number => {
      const modulePart = root.replace(/\/src(?:\/.*)?$/, '');
      const moduleLeaf = modulePart.split('/').pop() ?? modulePart;
      const tokens = moduleLeaf.toLowerCase().split(/[-_.]+/).filter(Boolean);
      if (tokens.length === 0) return 0;
      if (pkgSegments.has(tokens[tokens.length - 1])) return 2;
      if (tokens.some((t) => pkgSegments.has(t))) return 1;
      return 0;
    };

    return additionalRoots
      .map((root, index) => ({ root, index, score: scoreRoot(root) }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((entry) => entry.root);
  }

  private async resolveAndIndexImport(
    baseLocation: SourceLocation,
    imp: ImportDeclaration,
    analyzer: LanguageAnalyzer,
    sourceRoot: string,
    contextPackage?: string,
  ): Promise<ParsedFile | null> {
    const triedPaths = new Set<string>();
    const repoKey = this.buildRepoKey(baseLocation);
    const pkgHintKey = imp.packageName ? `${repoKey}:${imp.packageName}` : null;

    const tryResolveInRoot = async (root: string): Promise<ParsedFile | null> => {
      const candidates = analyzer.resolveImportCandidatePaths(imp, root);
      for (const candidatePath of candidates) {
        if (triedPaths.has(candidatePath)) {
          continue;
        }
        triedPaths.add(candidatePath);
        const targetLoc: SourceLocation = {
          ...baseLocation,
          filePath: candidatePath,
          line: undefined,
        };
        const parsed = await this.fetchAndParseFile(targetLoc, analyzer);
        if (parsed) {
          this.resolvedImportPaths.set(
            this.buildImportResolutionKey(baseLocation, imp),
            candidatePath,
          );
          if (pkgHintKey) {
            this.packageRootHintCache.set(pkgHintKey, root);
          }
          return parsed;
        }
      }
      return null;
    };

    // 1. If a previous import from the same package resolved in a sibling root, try it first
    const hintRoot = pkgHintKey ? this.packageRootHintCache.get(pkgHintKey) : undefined;
    if (hintRoot && hintRoot !== sourceRoot) {
      const fromHint = await tryResolveInRoot(hintRoot);
      if (fromHint) {
        return fromHint;
      }
    }

    // 2. Try the current module's primary source root
    const fromPrimary = await tryResolveInRoot(sourceRoot);
    if (fromPrimary) {
      return fromPrimary;
    }

    // 3. For likely in-project imports, probe discovered sibling module source roots
    const isLikelyProject = analyzer.isLikelyProjectImport
      ? analyzer.isLikelyProjectImport(imp, contextPackage)
      : true;
    if (!isLikelyProject) {
      return null;
    }

    const additionalRoots = await this.getAdditionalSourceRoots(baseLocation, analyzer, sourceRoot);
    const orderedRoots = this.orderAdditionalRootsForImport(additionalRoots, imp);
    for (const extraRoot of orderedRoots) {
      if (extraRoot === sourceRoot || extraRoot === hintRoot) {
        continue;
      }
      const fromExtra = await tryResolveInRoot(extraRoot);
      if (fromExtra) {
        return fromExtra;
      }
    }

    return null;
  }

  async fetchAndParseFile(
    location: SourceLocation,
    analyzer?: LanguageAnalyzer,
  ): Promise<ParsedFile | null> {
    const key = this.buildCacheKey(location);
    const cached = this.parsedFileCache.get(key);
    if (cached) {
      return cached;
    }
    if (this.missingFileCache.has(key)) {
      return null;
    }

    const existingPromise = this.inFlightFetches.get(key);
    if (existingPromise) {
      return existingPromise;
    }

    const effectiveAnalyzer = this.getAnalyzerForFile(location.filePath) ?? analyzer;
    if (!effectiveAnalyzer) {
      return null;
    }

    const promise = (async () => {
      try {
        const rawContent = await this.fetcher(location);
        if (rawContent === null) {
          this.missingFileCache.add(key);
          return null;
        }
        const parsed = effectiveAnalyzer.parseFile(rawContent, location.filePath);
        this.cacheParsedFile(key, parsed);
        return parsed;
      } catch {
        this.missingFileCache.add(key);
        return null;
      } finally {
        this.inFlightFetches.delete(key);
      }
    })();

    this.inFlightFetches.set(key, promise);
    return promise;
  }

  /**
   * Resolves a clicked or hovered token in the current file to its target
   * definition (either in the current file or an imported/same-package file).
   */
  async resolveTokenNavigation(context: TokenContext): Promise<NavigationTarget | null> {
    if (!this.currentLocation || !this.currentParsedFile) {
      return null;
    }

    const location = this.currentLocation;
    const currentFile = this.currentParsedFile;
    const analyzer = this.getAnalyzerForFile(location.filePath);
    const adapter = this.getAdapterById(location.host);
    if (!analyzer || !adapter || context.isPackageLine) {
      return null;
    }

    // 1. Clicking on an `import` line (including continuation lines of multi-line imports)
    const isInsideImport =
      context.isImportLine ||
      currentFile.imports.some(
        (i) => i.line <= context.line && (i.endLine ?? i.line) >= context.line,
      );
    if (isInsideImport) {
      return this.resolveImportLineNavigation(context, location, currentFile, analyzer, adapter);
    }

    // 2. Clicking on `super`
    if (context.token === 'super') {
      const enclosingType = this.findEnclosingType(currentFile, context.line);
      const superTypeName = enclosingType?.superTypes?.[0];
      if (superTypeName) {
        return this.resolveTypeTarget(
          superTypeName,
          context.isMethodCall,
          location,
          currentFile,
          analyzer,
          adapter,
          context.argCount,
        );
      }
      return null;
    }

    // 2b. Clicking on `this(...)` constructor delegation call
    if (context.token === 'this' && context.isMethodCall && !context.isDotAccess) {
      const enclosingType = this.findEnclosingType(currentFile, context.line);
      if (enclosingType) {
        const ctors = currentFile.symbols.filter(
          (s) => s.kind === 'constructor' && s.name === enclosingType.name,
        );
        const matchedCtor =
          (context.argCount !== undefined
            ? ctors.find(
                (c) =>
                  c.parameters?.length === context.argCount &&
                  !(c.line <= context.line && (c.endLine === undefined || c.endLine >= context.line)),
              ) ?? ctors.find((c) => c.parameters?.length === context.argCount)
            : undefined) ??
          ctors.find(
            (c) => !(c.line <= context.line && (c.endLine === undefined || c.endLine >= context.line)),
          ) ??
          ctors[0];
        if (matchedCtor) {
          return this.createNavigationTarget(
            adapter,
            location,
            currentFile.filePath,
            matchedCtor.line,
            matchedCtor.name,
            matchedCtor.kind,
          );
        }
      }
      return null;
    }

    // 3. Qualified reference: e.g. `userService.findUser()`, `UserUtils.format()`, `this.field`, `super.method()`
    if (context.qualifier) {
      return this.resolveQualifiedNavigation(
        context,
        location,
        currentFile,
        analyzer,
        adapter,
      );
    }

    if (context.isDotAccess) {
      return null;
    }

    // 4. Unqualified reference
    return this.resolveUnqualifiedNavigation(context, location, currentFile, analyzer, adapter);
  }

  private async resolveImportLineNavigation(
    context: TokenContext,
    location: SourceLocation,
    currentFile: ParsedFile,
    analyzer: LanguageAnalyzer,
    adapter: CodeHostAdapter,
  ): Promise<NavigationTarget | null> {
    const matchingImports = currentFile.imports.filter(
      (i) => i.line <= context.line && (i.endLine ?? i.line) >= context.line,
    );
    const imp =
      matchingImports.find(
        (i) =>
          i.alias === context.token ||
          i.memberName === context.token ||
          i.typeName === context.token,
      ) ?? matchingImports[0];
    if (!imp || analyzer.isExternalStandardImport(imp, currentFile.packageName)) {
      return null;
    }
    if (imp.isWildcard && !imp.isStatic && !imp.isNamespace) {
      return null;
    }

    const importKey = this.buildImportResolutionKey(location, imp);
    let targetPath = this.resolvedImportPaths.get(importKey);
    let parsedTarget: ParsedFile | null = null;

    if (targetPath) {
      parsedTarget =
        this.parsedFileCache.get(this.buildCacheKey({ ...location, filePath: targetPath })) ?? null;
    } else {
      parsedTarget = await this.resolveAndIndexImport(
        location,
        imp,
        analyzer,
        this.currentSourceRoot,
        currentFile.packageName,
      );
      targetPath = parsedTarget?.filePath;
    }

    if (!targetPath) {
      return null;
    }

    // Find specific symbol line inside the imported file
    let targetLine = 1;
    let symbolKind: NavigationTarget['symbolKind'] = 'file';
    let symbolName = imp.memberName && imp.memberName !== '*' ? imp.memberName : imp.typeName;

    if (parsedTarget) {
      const requestedOriginalName =
        imp.alias === context.token
          ? imp.memberName ?? imp.typeName
          : context.token;

      if (imp.isNamespace) {
        symbolKind = 'file';
        symbolName = imp.alias ?? imp.typeName;
      } else if (imp.memberName && imp.memberName !== '*') {
        const memberSym =
          parsedTarget.symbols.find((s) => s.name === requestedOriginalName) ??
          parsedTarget.symbols.find((s) => s.name === imp.memberName);
        if (memberSym) {
          targetLine = memberSym.line;
          symbolKind = memberSym.kind;
          symbolName = memberSym.name;
        }
      } else {
        const clickedSym = parsedTarget.symbols.find((s) => s.name === requestedOriginalName);
        const typeSym =
          clickedSym ?? parsedTarget.symbols.find((s) => s.name === imp.typeName) ?? parsedTarget.symbols[0];
        if (typeSym) {
          targetLine = typeSym.line;
          symbolKind = typeSym.kind;
          symbolName = typeSym.name;
        }
      }
    }

    return this.createNavigationTarget(
      adapter,
      location,
      targetPath,
      targetLine,
      symbolName,
      symbolKind,
    );
  }

  private async resolveQualifiedNavigation(
    context: TokenContext,
    location: SourceLocation,
    currentFile: ParsedFile,
    analyzer: LanguageAnalyzer,
    adapter: CodeHostAdapter,
  ): Promise<NavigationTarget | null> {
    const qualifier = context.qualifier!;
    const memberName = context.token;

    // Case 3a: `this.member` / Python `self.member` / `cls.member`
    if (qualifier === 'this' || qualifier === 'self' || qualifier === 'cls') {
      const enclosingType = this.findEnclosingType(currentFile, context.line);
      const localMember = this.findMemberInParsedFile(
        currentFile,
        memberName,
        context.isMethodCall,
        enclosingType?.name,
        context.argCount,
        context.line,
      );
      if (localMember) {
        return this.createNavigationTarget(
          adapter,
          location,
          currentFile.filePath,
          localMember.line,
          localMember.name,
          localMember.kind,
        );
      }
      if (enclosingType?.superTypes) {
        for (const superType of enclosingType.superTypes) {
          const superTarget = await this.findMemberInTypeName(
            superType,
            memberName,
            context.isMethodCall,
            location,
            currentFile,
            analyzer,
            adapter,
            new Set<string>(),
            context.argCount,
          );
          if (superTarget) return superTarget;
        }
      }
      return null;
    }

    // Case 3b: `super.member`
    if (qualifier === 'super') {
      const enclosingType = this.findEnclosingType(currentFile, context.line);
      if (enclosingType?.superTypes) {
        for (const superType of enclosingType.superTypes) {
          const superTarget = await this.findMemberInTypeName(
            superType,
            memberName,
            context.isMethodCall,
            location,
            currentFile,
            analyzer,
            adapter,
            new Set<string>(),
            context.argCount,
          );
          if (superTarget) return superTarget;
        }
      }
      return null;
    }

    // Case 3b2: `qualifier` is a namespace or module import
    // (e.g. `import * as utils from './utils'; utils.format()`, Python `import pkg.utils as u; u.run()`,
    // or Python `from . import utils; utils.run()`)
    const namespaceImp =
      currentFile.imports.find(
        (imp) =>
          imp.isNamespace &&
          (imp.alias === qualifier || imp.typeName === qualifier || imp.importedPath === qualifier) &&
          !analyzer.isExternalStandardImport(imp, currentFile.packageName),
      ) ??
      currentFile.imports.find(
        (imp) =>
          !imp.isStatic &&
          !imp.isWildcard &&
          (imp.alias === qualifier || (!imp.alias && imp.memberName === qualifier)) &&
          !analyzer.isExternalStandardImport(imp, currentFile.packageName),
      );
    if (namespaceImp) {
      const sourceRoot = analyzer.inferSourceRoot(currentFile.filePath, currentFile.packageName);
      const nsFile = await this.resolveAndIndexImport(
        location,
        namespaceImp,
        analyzer,
        sourceRoot,
        currentFile.packageName,
      );
      if (nsFile) {
        const expectedModName = namespaceImp.memberName ?? namespaceImp.typeName;
        const isModuleFile =
          Boolean(namespaceImp.isNamespace) ||
          nsFile.filePath.endsWith(`/${expectedModName}.py`) ||
          nsFile.filePath === `${expectedModName}.py` ||
          nsFile.filePath.endsWith(`/${expectedModName}/__init__.py`) ||
          nsFile.filePath === `${expectedModName}/__init__.py`;

        if (isModuleFile) {
          const nsMember =
            this.findMemberInParsedFile(
              nsFile,
              memberName,
              context.isMethodCall,
              undefined,
              context.argCount,
            ) ?? nsFile.symbols.find((s) => s.name === memberName);
          if (nsMember) {
            return this.createNavigationTarget(
              adapter,
              location,
              nsFile.filePath,
              nsMember.line,
              nsMember.name,
              nsMember.kind,
            );
          }
        }
      }
    }

    // Case 3c: `qualifier` is a local variable, parameter, or field in currentFile
    const receiverType = this.resolveReceiverTypeName(currentFile, qualifier, context.line);
    if (receiverType) {
      const memberTarget = await this.findMemberInTypeName(
        receiverType,
        memberName,
        context.isMethodCall,
        location,
        currentFile,
        analyzer,
        adapter,
        new Set<string>(),
        context.argCount,
      );
      if (memberTarget) {
        return memberTarget;
      }
    }

    // Case 3d: `qualifier` is itself a Type name (e.g. `UserUtils.format()`, `Filter.Result.DENY`, `Outer.Inner`)
    return this.findMemberInTypeName(
      qualifier,
      memberName,
      context.isMethodCall,
      location,
      currentFile,
      analyzer,
      adapter,
      new Set<string>(),
      context.argCount,
    );
  }

  private async resolveUnqualifiedNavigation(
    context: TokenContext,
    location: SourceLocation,
    currentFile: ParsedFile,
    analyzer: LanguageAnalyzer,
    adapter: CodeHostAdapter,
  ): Promise<NavigationTarget | null> {
    const token = context.token;

    // Check if preceded by `new ` -> Constructor / Type navigation
    const beforeToken = context.lineText.slice(0, context.column).trimEnd();
    const isNewConstruction = /\bnew(?:\s*<[^<>]*>)?$/.test(beforeToken);
    if (isNewConstruction) {
      return this.resolveTypeTarget(
        token,
        true,
        location,
        currentFile,
        analyzer,
        adapter,
        context.argCount,
      );
    }

    // 1. If it is a method call `foo(...)`
    if (context.isMethodCall) {
      const enclosingType = this.findEnclosingType(currentFile, context.line);

      // 1a. Same-file method, function, constructor, or Kotlin-style class construction `User(...)`
      const sameFileMethod = this.findMemberInParsedFile(
        currentFile,
        token,
        true,
        enclosingType?.name,
        context.argCount,
        context.line,
      );
      if (sameFileMethod) {
        return this.createNavigationTarget(
          adapter,
          location,
          currentFile.filePath,
          sameFileMethod.line,
          sameFileMethod.name,
          sameFileMethod.kind,
        );
      }

      const sameFileConstructedType = currentFile.symbols.find(
        (s) => s.name === token && (s.kind === 'class' || s.kind === 'record'),
      );
      if (sameFileConstructedType) {
        return this.createNavigationTarget(
          adapter,
          location,
          currentFile.filePath,
          sameFileConstructedType.line,
          sameFileConstructedType.name,
          sameFileConstructedType.kind,
        );
      }

      // 1b. Static imports (`import static pkg.Utils.foo;` or `import static pkg.Utils.*;`)
      const staticTarget = await this.resolveStaticImportMember(
        token,
        true,
        location,
        currentFile,
        analyzer,
        adapter,
        context.argCount,
      );
      if (staticTarget) {
        return staticTarget;
      }

      // 1c. Named / default / aliased imports (JS/TS functions & classes, Kotlin top-level functions & constructors)
      const namedImportTarget = await this.resolveNamedImportSymbol(
        token,
        true,
        location,
        currentFile,
        analyzer,
        adapter,
        context.argCount,
      );
      if (namedImportTarget) {
        return namedImportTarget;
      }

      // 1d. Kotlin-style constructor call without `new` (e.g. `User("Alice")`) for same-package / wildcard types
      if (/^[A-Z]/.test(token)) {
        const ctorTypeTarget = await this.resolveTypeTarget(
          token,
          true,
          location,
          currentFile,
          analyzer,
          adapter,
          context.argCount,
        );
        if (ctorTypeTarget) {
          return ctorTypeTarget;
        }
      }

      // 1e. Superclass methods
      if (enclosingType?.superTypes) {
        for (const superType of enclosingType.superTypes) {
          const superMethod = await this.findMemberInTypeName(
            superType,
            token,
            true,
            location,
            currentFile,
            analyzer,
            adapter,
            new Set<string>(),
            context.argCount,
          );
          if (superMethod) return superMethod;
        }
      }

      return null;
    }

    // 2. Not a method call: check local variable / method parameter in scope first
    const scopedVar = this.findScopedVariable(currentFile, token, context.line);
    if (scopedVar && scopedVar.line !== context.line) {
      return this.createNavigationTarget(
        adapter,
        location,
        currentFile.filePath,
        scopedVar.line,
        scopedVar.name,
        'field',
      );
    }

    // 3. Check same-file symbol (type, field, enum constant, method, function)
    const enclosingType = this.findEnclosingType(currentFile, context.line);
    const sameFileSym =
      currentFile.symbols.find(
        (s) => s.name === token && s.parentType === enclosingType?.name && !isCallableSymbolKind(s.kind),
      ) ??
      currentFile.symbols.find((s) => s.name === token && !isCallableSymbolKind(s.kind)) ??
      currentFile.symbols.find((s) => s.name === token);

    if (sameFileSym) {
      return this.createNavigationTarget(
        adapter,
        location,
        currentFile.filePath,
        sameFileSym.line,
        sameFileSym.name,
        sameFileSym.kind,
      );
    }

    // 4. Check static imports (constants/fields)
    const staticFieldTarget = await this.resolveStaticImportMember(
      token,
      false,
      location,
      currentFile,
      analyzer,
      adapter,
    );
    if (staticFieldTarget) {
      return staticFieldTarget;
    }

    // 4b. Check named / default / namespace / aliased imports (JS/TS consts/functions/types, Kotlin aliases/top-level vals)
    const namedTarget = await this.resolveNamedImportSymbol(
      token,
      false,
      location,
      currentFile,
      analyzer,
      adapter,
    );
    if (namedTarget) {
      return namedTarget;
    }

    // 5. Check imported types, wildcard imports, or same-package types
    const typeTarget = await this.resolveTypeTarget(
      token,
      false,
      location,
      currentFile,
      analyzer,
      adapter,
    );
    if (typeTarget) {
      return typeTarget;
    }

    // 6. Check inherited fields in superclasses
    if (enclosingType?.superTypes) {
      for (const superType of enclosingType.superTypes) {
        const superField = await this.findMemberInTypeName(
          superType,
          token,
          false,
          location,
          currentFile,
          analyzer,
          adapter,
        );
        if (superField) return superField;
      }
    }

    return null;
  }

  private async resolveTypeTarget(
    typeName: string,
    preferConstructor: boolean,
    location: SourceLocation,
    currentFile: ParsedFile,
    analyzer: LanguageAnalyzer,
    adapter: CodeHostAdapter,
    argCount?: number,
  ): Promise<NavigationTarget | null> {
    const resolvedFile = await this.resolveParsedFileForType(
      typeName,
      location,
      currentFile,
      analyzer,
    );
    if (!resolvedFile) {
      return null;
    }

    const simpleTypeName = typeName.includes('.')
      ? typeName.split('.').pop()!
      : typeName;

    // If `simpleTypeName` was imported via an alias (e.g. `import { Foo as Bar }` or `import pkg.Foo as Bar`),
    // look up the original exported symbol name inside `resolvedFile`.
    const aliasImport = currentFile.imports.find(
      (imp) => !imp.isStatic && !imp.isWildcard && imp.alias === simpleTypeName,
    );
    const lookupName = aliasImport?.memberName ?? aliasImport?.typeName ?? simpleTypeName;

    let sym: SymbolDefinition | undefined;
    if (preferConstructor) {
      const ctors = resolvedFile.symbols.filter(
        (s) => s.kind === 'constructor' && (s.name === lookupName || s.parentType === lookupName),
      );
      sym =
        (argCount !== undefined
          ? ctors.find((s) => s.parameters?.length === argCount)
          : undefined) ?? ctors[0];
    }
    if (!sym) {
      sym =
        resolvedFile.symbols.find(
          (s) => s.name === lookupName && isTypeSymbolKind(s.kind),
        ) ??
        resolvedFile.symbols.find((s) => s.name === lookupName) ??
        resolvedFile.symbols[0];
    }

    const line = sym?.line ?? 1;
    const kind = sym?.kind ?? 'class';
    return this.createNavigationTarget(
      adapter,
      location,
      resolvedFile.filePath,
      line,
      sym?.name ?? lookupName,
      kind,
    );
  }

  private async findMemberInTypeName(
    typeName: string,
    memberName: string,
    isMethodCall: boolean,
    location: SourceLocation,
    currentFile: ParsedFile,
    analyzer: LanguageAnalyzer,
    adapter: CodeHostAdapter,
    visitedTypes = new Set<string>(),
    argCount?: number,
  ): Promise<NavigationTarget | null> {
    if (visitedTypes.has(typeName)) {
      return null;
    }
    visitedTypes.add(typeName);

    const targetFile = await this.resolveParsedFileForType(
      typeName,
      location,
      currentFile,
      analyzer,
    );
    if (!targetFile) {
      return null;
    }

    const preferredParent = typeName.includes('.')
      ? typeName.split('.').pop()!
      : typeName;

    const memberSym = this.findMemberInParsedFile(
      targetFile,
      memberName,
      isMethodCall,
      preferredParent,
      argCount,
    );
    if (memberSym) {
      return this.createNavigationTarget(
        adapter,
        location,
        targetFile.filePath,
        memberSym.line,
        memberSym.name,
        memberSym.kind,
      );
    }

    // Check superTypes of `preferredParent` within `targetFile`
    const typeSym = targetFile.symbols.find(
      (s) => s.name === preferredParent && isTypeSymbolKind(s.kind),
    );
    if (typeSym?.superTypes) {
      for (const superType of typeSym.superTypes) {
        const inherited = await this.findMemberInTypeName(
          superType,
          memberName,
          isMethodCall,
          { ...location, filePath: targetFile.filePath },
          targetFile,
          analyzer,
          adapter,
          visitedTypes,
          argCount,
        );
        if (inherited) {
          return inherited;
        }
      }
    }

    return null;
  }

  private async resolveParsedFileForType(
    typeName: string,
    location: SourceLocation,
    contextFile: ParsedFile,
    analyzer: LanguageAnalyzer,
  ): Promise<ParsedFile | null> {
    const simpleName = typeName.includes('.') ? typeName.split('.').pop()! : typeName;
    const outerName = typeName.includes('.') ? typeName.split('.')[0] : typeName;

    // 1. Defined in the contextFile itself?
    const inContext = contextFile.symbols.find(
      (s) => (s.name === simpleName || s.name === outerName) && isTypeSymbolKind(s.kind),
    );
    if (inContext) {
      return contextFile;
    }

    const sourceRoot = analyzer.inferSourceRoot(contextFile.filePath, contextFile.packageName);

    // 2. Explicitly imported in contextFile?
    const explicitImport = contextFile.imports.find(
      (imp) =>
        !imp.isStatic &&
        !imp.isWildcard &&
        (imp.alias === typeName ||
          imp.alias === outerName ||
          imp.memberName === typeName ||
          imp.memberName === outerName ||
          imp.typeName === typeName ||
          imp.typeName === outerName ||
          imp.importedPath.endsWith(`.${typeName}`) ||
          imp.importedPath.endsWith(`.${outerName}`)),
    );
    if (explicitImport) {
      if (analyzer.isExternalStandardImport(explicitImport, contextFile.packageName)) {
        return null;
      }
      const resolved = await this.resolveAndIndexImport(
        location,
        explicitImport,
        analyzer,
        sourceRoot,
        contextFile.packageName,
      );
      if (resolved) {
        return resolved;
      }
    }

    // 3. Only probe wildcard / same-package files if `outerName` looks like a non-builtin type identifier
    if (!/^[A-Z]/.test(outerName) || analyzer.isBuiltinType?.(outerName)) {
      return null;
    }

    // 4. Check wildcard imports (`import com.example.model.*;`)
    const wildcardImports = contextFile.imports.filter(
      (imp) => !imp.isStatic && imp.isWildcard && !analyzer.isExternalStandardImport(imp, contextFile.packageName),
    );
    for (const wildImp of wildcardImports) {
      const syntheticImp: ImportDeclaration = {
        ...wildImp,
        importedPath: `${wildImp.packageName}.${outerName}`,
        typeName: outerName,
        isWildcard: false,
      };
      const resolved = await this.resolveAndIndexImport(
        location,
        syntheticImp,
        analyzer,
        sourceRoot,
        contextFile.packageName,
      );
      if (resolved) {
        return resolved;
      }
    }

    // 5. Check same-package file in the same directory as `contextFile`
    const samePkgPath = analyzer.resolveSamePackagePath(outerName, contextFile.filePath);
    if (samePkgPath && samePkgPath !== contextFile.filePath) {
      const resolvedSamePkg = await this.fetchAndParseFile(
        { ...location, filePath: samePkgPath, line: undefined },
        analyzer,
      );
      if (resolvedSamePkg) {
        return resolvedSamePkg;
      }
    }

    return null;
  }

  private async resolveStaticImportMember(
    memberName: string,
    isMethodCall: boolean,
    location: SourceLocation,
    currentFile: ParsedFile,
    analyzer: LanguageAnalyzer,
    adapter: CodeHostAdapter,
    argCount?: number,
  ): Promise<NavigationTarget | null> {
    const sourceRoot = analyzer.inferSourceRoot(currentFile.filePath, currentFile.packageName);
    const staticImports = currentFile.imports.filter(
      (imp) => imp.isStatic && !analyzer.isExternalStandardImport(imp, currentFile.packageName),
    );

    for (const imp of staticImports) {
      if (!imp.isWildcard && imp.memberName !== memberName) {
        continue;
      }
      const targetFile = await this.resolveAndIndexImport(
        location,
        imp,
        analyzer,
        sourceRoot,
        currentFile.packageName,
      );
      if (!targetFile) continue;

      const sym = this.findMemberInParsedFile(
        targetFile,
        memberName,
        isMethodCall,
        imp.typeName,
        argCount,
      );
      if (sym) {
        return this.createNavigationTarget(
          adapter,
          location,
          targetFile.filePath,
          sym.line,
          sym.name,
          sym.kind,
        );
      }
    }

    return null;
  }

  private async resolveNamedImportSymbol(
    localName: string,
    isMethodCall: boolean,
    location: SourceLocation,
    currentFile: ParsedFile,
    analyzer: LanguageAnalyzer,
    adapter: CodeHostAdapter,
    argCount?: number,
  ): Promise<NavigationTarget | null> {
    const matchingImports = currentFile.imports.filter(
      (imp) =>
        !imp.isStatic &&
        !analyzer.isExternalStandardImport(imp, currentFile.packageName) &&
        (imp.alias === localName ||
          (!imp.alias && (imp.memberName === localName || imp.typeName === localName))),
    );
    if (matchingImports.length === 0) {
      return null;
    }

    const sourceRoot = analyzer.inferSourceRoot(currentFile.filePath, currentFile.packageName);
    for (const imp of matchingImports) {
      const targetFile = await this.resolveAndIndexImport(
        location,
        imp,
        analyzer,
        sourceRoot,
        currentFile.packageName,
      );
      if (!targetFile) {
        continue;
      }

      if (imp.isNamespace) {
        return this.createNavigationTarget(
          adapter,
          location,
          targetFile.filePath,
          1,
          imp.alias ?? localName,
          'file',
        );
      }

      const originalName = imp.memberName && imp.memberName !== '*' ? imp.memberName : imp.typeName;

      if (isMethodCall) {
        const callable = this.findMemberInParsedFile(
          targetFile,
          originalName,
          true,
          undefined,
          argCount,
        );
        if (callable) {
          return this.createNavigationTarget(
            adapter,
            location,
            targetFile.filePath,
            callable.line,
            callable.name,
            callable.kind,
          );
        }

        // Constructor call for an imported class (e.g. Kotlin `User("Alice")`)
        const ctor = targetFile.symbols.find(
          (s) => s.kind === 'constructor' && (s.name === originalName || s.parentType === originalName),
        );
        if (ctor) {
          return this.createNavigationTarget(
            adapter,
            location,
            targetFile.filePath,
            ctor.line,
            ctor.name,
            ctor.kind,
          );
        }

        const classSym = targetFile.symbols.find(
          (s) => s.name === originalName && isTypeSymbolKind(s.kind),
        );
        if (classSym) {
          return this.createNavigationTarget(
            adapter,
            location,
            targetFile.filePath,
            classSym.line,
            classSym.name,
            classSym.kind,
          );
        }
      }

      const exactSym =
        targetFile.symbols.find((s) => s.name === originalName && !s.parentType) ??
        targetFile.symbols.find((s) => s.name === originalName) ??
        (imp.isDefault ? targetFile.symbols[0] : undefined);
      if (exactSym) {
        return this.createNavigationTarget(
          adapter,
          location,
          targetFile.filePath,
          exactSym.line,
          exactSym.name,
          exactSym.kind,
        );
      }
    }

    return null;
  }

  private findMemberInParsedFile(
    file: ParsedFile,
    memberName: string,
    isMethodCall: boolean,
    preferredParentType?: string,
    argCount?: number,
    callLine?: number,
  ): SymbolDefinition | undefined {
    const candidates = file.symbols.filter((s) => s.name === memberName);
    if (candidates.length === 0) return undefined;

    if (isMethodCall) {
      const methods = candidates.filter((s) => isCallableSymbolKind(s.kind));
      if (methods.length > 0) {
        const isNotEnclosingCall = (s: SymbolDefinition) =>
          callLine === undefined ||
          s.line === callLine ||
          !(s.line < callLine && (s.endLine === undefined || s.endLine >= callLine));

        const parentMatches = preferredParentType
          ? methods.filter((s) => s.parentType === preferredParentType)
          : methods;
        const pool = parentMatches.length > 0 ? parentMatches : methods;

        if (argCount !== undefined) {
          const exactArgAndNotSelf = pool.find(
            (s) => s.parameters?.length === argCount && isNotEnclosingCall(s),
          );
          if (exactArgAndNotSelf) return exactArgAndNotSelf;

          const exactArg = pool.find((s) => s.parameters?.length === argCount);
          if (exactArg) return exactArg;
        }

        return pool.find((s) => isNotEnclosingCall(s)) ?? pool[0];
      }

      return candidates.find((s) => s.kind === 'constructor');
    }

    return (
      candidates.find((s) => !isCallableSymbolKind(s.kind) && s.parentType === preferredParentType) ??
      candidates.find((s) => !isCallableSymbolKind(s.kind)) ??
      candidates[0]
    );
  }

  private findEnclosingType(file: ParsedFile, line: number): SymbolDefinition | undefined {
    const types = file.symbols.filter(
      (s) =>
        isTypeSymbolKind(s.kind) &&
        s.line <= line &&
        (s.endLine === undefined || s.endLine >= line),
    );
    // Return the innermost enclosing type (the one starting latest before `line`)
    return types.sort((a, b) => b.line - a.line)[0];
  }

  private findScopedVariable(file: ParsedFile, name: string, line: number) {
    const matches = file.variables.filter(
      (v) => v.name === name && v.line <= line && v.scopeStartLine <= line && v.scopeEndLine >= line,
    );
    return matches.sort((a, b) => b.line - a.line)[0];
  }

  private resolveReceiverTypeName(
    file: ParsedFile,
    receiverName: string,
    line: number,
  ): string | undefined {
    // 1. Local variable or method parameter in scope
    const localVar = this.findScopedVariable(file, receiverName, line);
    if (localVar) {
      return localVar.typeName;
    }

    // 2. Class field in enclosing type (or any type in file)
    const enclosingType = this.findEnclosingType(file, line);
    const field =
      file.symbols.find(
        (s) => s.kind === 'field' && s.name === receiverName && s.parentType === enclosingType?.name,
      ) ?? file.symbols.find((s) => s.kind === 'field' && s.name === receiverName);

    return field?.typeName;
  }

  async findSubtypes(symbol: SymbolDefinition): Promise<SubtypeSearchResult> {
    const baseResult: SubtypeSearchResult = {
      targetTypeName: symbol.name,
      targetKind: symbol.kind,
      subtypes: [],
    };

    if (!this.currentLocation || !this.currentParsedFile) {
      return baseResult;
    }

    const location = this.currentLocation;
    const parsedFile = this.currentParsedFile;
    const adapter = this.getAdapterById(location.host);
    const analyzer = this.getAnalyzerForFile(location.filePath);
    if (!adapter || !analyzer || !analyzer.findSubtypesInParsedFile) {
      return baseResult;
    }

    const cacheKey = `${this.buildCacheKey(location)}::subtypes::${symbol.name}`;
    const cached = this.subtypeSearchCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const queries = analyzer.buildSubtypeSearchQueries?.(symbol) ?? [`extends ${symbol.name}`];
    const primaryQuery = queries[0] ?? `extends ${symbol.name}`;
    const searchPageUrl = adapter.buildSearchPageUrl?.(location, primaryQuery);
    const fileExtMatch = location.filePath.match(/\.([A-Za-z0-9]+)$/);
    const primaryExt = fileExtMatch?.[1]?.toLowerCase() ?? analyzer.extensions[0]?.replace(/^\./, '');

    const collected: SubtypeMatch[] = [];
    const seenKeys = new Set<string>();
    const addSubtype = (
      filePath: string,
      subSym: SymbolDefinition,
      relation: 'extends' | 'implements',
    ) => {
      const cleanPath = filePath.replace(/^\/+/, '');
      const dedupeKey = `${cleanPath}:${subSym.line}:${subSym.name}`;
      if (seenKeys.has(dedupeKey)) {
        return;
      }
      seenKeys.add(dedupeKey);
      const targetLoc: SourceLocation = {
        ...location,
        filePath: cleanPath,
        line: subSym.line,
      };
      collected.push({
        name: subSym.name,
        kind: subSym.kind,
        location: targetLoc,
        url: adapter.buildBlobUrl(targetLoc),
        relation,
        filePath: cleanPath,
      });
    };

    // 1. Check same-file nested/sibling types first
    const sameFileMatches = analyzer.findSubtypesInParsedFile(
      parsedFile,
      symbol.name,
      parsedFile.packageName,
    );
    for (const m of sameFileMatches) {
      if (m.symbol.name !== symbol.name || m.symbol.line !== symbol.line) {
        addSubtype(location.filePath, m.symbol, m.relation);
      }
    }

    // 2. Run on-demand host code search across the repository
    let authRequired = false;
    let rateLimited = false;
    let error: string | undefined;

    if (
      this.codeSearcher &&
      adapter.buildCodeSearchRequest &&
      adapter.parseCodeSearchResponse &&
      queries.length > 0
    ) {
      const candidateFiles = new Map<string, CodeSearchFileMatch>();
      const cleanCurrentPath = location.filePath.replace(/^\/+/, '');

      for (const query of queries) {
        const req = adapter.buildCodeSearchRequest(location, query, primaryExt);
        const querySearchUrl = adapter.buildSearchPageUrl?.(location, query) ?? searchPageUrl;
        try {
          const httpRes = await this.codeSearcher(req);
          const parsedSearch = adapter.parseCodeSearchResponse(
            httpRes.status,
            httpRes.body,
            location,
            querySearchUrl,
          );
          if (parsedSearch.authRequired) {
            authRequired = true;
            break;
          }
          if (parsedSearch.rateLimited) {
            rateLimited = true;
            break;
          }
          if (parsedSearch.error && !error) {
            error = parsedSearch.error;
          }
          for (const fileMatch of parsedSearch.matches) {
            const cleanPath = fileMatch.filePath.replace(/^\/+/, '');
            if (!cleanPath || cleanPath === cleanCurrentPath || !analyzer.matchesFile(cleanPath)) {
              continue;
            }
            const existing = candidateFiles.get(cleanPath);
            if (existing) {
              existing.chunks.push(...fileMatch.chunks);
            } else {
              candidateFiles.set(cleanPath, {
                filePath: cleanPath,
                chunks: [...fileMatch.chunks],
              });
            }
          }
        } catch {
          if (!error) {
            error = 'Code search request failed.';
          }
        }
      }

      // 3. Verify candidate files by fetching & parsing (bounded concurrency & cap)
      const MAX_VERIFY_FILES = 20;
      const candidatesList = Array.from(candidateFiles.values()).slice(0, MAX_VERIFY_FILES);
      let nextIdx = 0;

      const worker = async () => {
        while (nextIdx < candidatesList.length) {
          const currentIdx = nextIdx++;
          const candidate = candidatesList[currentIdx];
          const candidateLoc: SourceLocation = {
            ...location,
            filePath: candidate.filePath,
          };

          const candidateParsed = await this.fetchAndParseFile(candidateLoc, analyzer);
          if (candidateParsed) {
            const verified = analyzer.findSubtypesInParsedFile!(
              candidateParsed,
              symbol.name,
              parsedFile.packageName,
            );
            for (const m of verified) {
              addSubtype(candidate.filePath, m.symbol, m.relation);
            }
            continue;
          }

          // Fallback: if raw file fetch failed (e.g. default branch differs from viewed commit),
          // inspect the returned search chunks directly.
          for (const chunk of candidate.chunks) {
            const chunkParsed = analyzer.parseFile(chunk.text, candidate.filePath);
            const chunkMatches = analyzer.findSubtypesInParsedFile!(
              chunkParsed,
              symbol.name,
              parsedFile.packageName,
            );
            for (const m of chunkMatches) {
              addSubtype(
                candidate.filePath,
                { ...m.symbol, line: m.symbol.line + Math.max(0, chunk.lineStart - 1) },
                m.relation,
              );
            }
          }
        }
      };

      const workerCount = Math.min(this.concurrency, candidatesList.length);
      if (workerCount > 0) {
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      }
    }

    const cleanCurrentPath = location.filePath.replace(/^\/+/, '');
    collected.sort((a, b) => {
      const aSame = a.filePath === cleanCurrentPath ? 0 : 1;
      const bSame = b.filePath === cleanCurrentPath ? 0 : 1;
      if (aSame !== bSame) return aSame - bSame;
      const nameCmp = a.name.localeCompare(b.name);
      return nameCmp !== 0 ? nameCmp : a.filePath.localeCompare(b.filePath);
    });

    const result: SubtypeSearchResult = {
      targetTypeName: symbol.name,
      targetKind: symbol.kind,
      subtypes: collected,
      authRequired: authRequired || undefined,
      rateLimited: rateLimited || undefined,
      error: collected.length === 0 ? error : undefined,
      searchPageUrl,
    };

    if (!authRequired && !rateLimited && !error) {
      this.subtypeSearchCache.set(cacheKey, result);
    }

    return result;
  }

  private createNavigationTarget(
    adapter: CodeHostAdapter,
    baseLocation: SourceLocation,
    targetFilePath: string,
    targetLine: number,
    symbolName: string,
    symbolKind: NavigationTarget['symbolKind'],
  ): NavigationTarget {
    const cleanBase = baseLocation.filePath.replace(/^\/+/, '');
    const cleanTarget = targetFilePath.replace(/^\/+/, '');
    const isSameFile = cleanBase === cleanTarget;

    const targetLocation: SourceLocation = {
      ...baseLocation,
      filePath: cleanTarget,
      line: targetLine,
    };

    const url = adapter.buildBlobUrl(targetLocation);
    const shortFile = cleanTarget.split('/').pop() ?? cleanTarget;
    const description = isSameFile
      ? `${symbolName} (line ${targetLine})`
      : `${shortFile}:${targetLine} (${cleanTarget})`;

    return {
      location: targetLocation,
      url,
      symbolName,
      symbolKind,
      description,
      isSameFile,
    };
  }
}

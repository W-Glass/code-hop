import {
  CodeHostAdapter,
  CodeSearchChunk,
  CodeSearchFileMatch,
  CodeSearchResult,
  HostCodeSearchRequest,
  SourceLocation,
} from '../../core/types';

export function extractLineTextFromElement(el: Element): string {
  const rawText = el.textContent ?? '';
  if (rawText.replace(/\r?\n/g, '').length > 0) {
    return rawText.replace(/\r?\n/g, '');
  }

  let reconstructed = '';
  const walk = (node: Node) => {
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i];
      if (child.nodeType === 3) {
        reconstructed += (child.textContent ?? '').replace(/\r?\n/g, '');
      } else if (child.nodeType === 1) {
        const childEl = child as Element;
        const codeText = childEl.getAttribute('data-code-text');
        if (codeText !== null) {
          reconstructed += codeText.replace(/\r?\n/g, '');
        } else {
          walk(childEl);
        }
      }
    }
  };
  walk(el);
  return reconstructed;
}

export class GitHubAdapter implements CodeHostAdapter {
  readonly id = 'github';

  matchesUrl(url: string): boolean {
    try {
      const parsed = new URL(url);
      return (
        (parsed.hostname === 'github.com' || parsed.hostname === 'www.github.com') &&
        /^\/[^/]+\/[^/]+\/blob\/.+/.test(parsed.pathname)
      );
    } catch {
      return false;
    }
  }

  parseCodePageUrl(url: string, doc?: Document): SourceLocation | null {
    try {
      const parsed = new URL(url);
      if (parsed.hostname !== 'github.com' && parsed.hostname !== 'www.github.com') {
        return null;
      }

      const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
      if (!match) {
        return null;
      }

      const owner = decodeURIComponent(match[1]);
      const repo = decodeURIComponent(match[2]);
      const refAndPath = match[3];

      let line: number | undefined;
      if (parsed.hash) {
        const lineMatch = parsed.hash.match(/^#L(\d+)/);
        if (lineMatch) {
          line = parseInt(lineMatch[1], 10);
        }
      }

      // Check embedded data in document if available to accurately split branch names with slashes
      if (doc) {
        const embeddedLoc = this.extractLocationFromEmbeddedData(
          doc,
          owner,
          repo,
          refAndPath,
          line,
        );
        if (embeddedLoc) {
          return embeddedLoc;
        }
      }

      const firstSlash = refAndPath.indexOf('/');
      if (firstSlash === -1) {
        return null;
      }

      const ref = decodeURIComponent(refAndPath.slice(0, firstSlash));
      const filePath = refAndPath
        .slice(firstSlash + 1)
        .split('/')
        .map((seg) => decodeURIComponent(seg))
        .join('/');

      return {
        host: this.id,
        owner,
        repo,
        ref,
        filePath,
        line,
      };
    } catch {
      return null;
    }
  }

  private extractLocationFromEmbeddedData(
    doc: Document,
    owner: string,
    repo: string,
    refAndPath: string,
    line?: number,
  ): SourceLocation | null {
    try {
      const script = doc.querySelector('script[data-target="react-app.embeddedData"]');
      if (!script?.textContent) return null;
      const data = JSON.parse(script.textContent);
      const payload = data?.payload;
      if (!payload || typeof payload !== 'object') return null;

      let refName: string | undefined = payload?.refInfo?.name;
      let filePath: string | undefined = payload?.path;

      if (!refName || typeof filePath !== 'string') {
        for (const val of Object.values(payload) as Array<Record<string, any>>) {
          if (val && typeof val === 'object') {
            if (!refName && typeof val.refInfo?.name === 'string') {
              refName = val.refInfo.name;
            }
            if (typeof filePath !== 'string' && typeof val.path === 'string') {
              filePath = val.path;
            }
          }
        }
      }

      if (refName && typeof filePath === 'string') {
        const decodedRefAndPath = refAndPath
          .split('/')
          .map((seg) => decodeURIComponent(seg))
          .join('/');
        const cleanFilePath = filePath.replace(/^\/+/, '');
        if (decodedRefAndPath === `${refName}/${cleanFilePath}`) {
          return {
            host: this.id,
            owner,
            repo,
            ref: refName,
            filePath: cleanFilePath,
            line,
          };
        }
      }
    } catch {
      // Ignore JSON parse errors and fall back to URL splitting
    }
    return null;
  }

  buildRawFileUrl(location: SourceLocation): string {
    const cleanPath = location.filePath
      .replace(/^\/+/, '')
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/');
    const encodedRef = location.ref
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/');
    return `https://raw.githubusercontent.com/${encodeURIComponent(location.owner)}/${encodeURIComponent(location.repo)}/${encodedRef}/${cleanPath}`;
  }

  buildBlobUrl(location: SourceLocation): string {
    const cleanPath = location.filePath
      .replace(/^\/+/, '')
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/');
    const encodedRef = location.ref
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/');
    const lineAnchor = location.line ? `#L${location.line}` : '';
    return `https://github.com/${encodeURIComponent(location.owner)}/${encodeURIComponent(location.repo)}/blob/${encodedRef}/${cleanPath}${lineAnchor}`;
  }

  extractCodeFromDocument(doc: Document, currentFilePath?: string): string | null {
    // 1. Modern GitHub React view: embedded JSON data with rawLines (uncollapsed, exact 1-to-1 lines)
    const embeddedScript = doc.querySelector('script[data-target="react-app.embeddedData"]');
    if (embeddedScript?.textContent) {
      try {
        const data = JSON.parse(embeddedScript.textContent);
        const payload = data?.payload;
        if (payload && typeof payload === 'object') {
          let embeddedPath: string | undefined = payload?.path;
          let rawLines: unknown =
            payload?.blob?.rawLines ??
            payload?.['codeViewBlobLayoutRoute.StyledBlob']?.rawLines ??
            payload?.codeViewBlobLayoutRoute?.blob?.rawLines ??
            payload?.codeViewBlobRoute?.blob?.rawLines;

          for (const val of Object.values(payload) as Array<Record<string, any>>) {
            if (val && typeof val === 'object') {
              if (typeof embeddedPath !== 'string' && typeof val.path === 'string') {
                embeddedPath = val.path;
              }
              if (!Array.isArray(rawLines)) {
                if (Array.isArray(val.rawLines)) {
                  rawLines = val.rawLines;
                } else if (Array.isArray(val.blob?.rawLines)) {
                  rawLines = val.blob.rawLines;
                }
              }
            }
          }

          const pathMatches =
            !currentFilePath ||
            !embeddedPath ||
            embeddedPath.replace(/^\/+/, '') === currentFilePath.replace(/^\/+/, '');

          if (pathMatches && Array.isArray(rawLines) && rawLines.length > 0) {
            return (rawLines as string[]).join('\n');
          }
        }
      } catch {
        // Ignore parse error
      }
    }

    // 2. Modern GitHub React view: read-only cursor textarea holds the file contents
    const textarea = doc.querySelector<HTMLTextAreaElement>('textarea#read-only-cursor-text-area');
    if (textarea && typeof textarea.value === 'string' && textarea.value.length > 0) {
      return textarea.value;
    }

    // 3. Modern GitHub React code line DOM nodes (strip literal '\n' inside empty line divs)
    const reactLines = doc.querySelectorAll<HTMLElement>(
      '.react-code-line-contents, .react-file-line',
    );
    if (reactLines.length > 0) {
      return Array.from(reactLines)
        .map((el) => extractLineTextFromElement(el))
        .join('\n');
    }

    // 4. Classic GitHub table view
    const classicLines = doc.querySelectorAll<HTMLElement>('td.blob-code-inner');
    if (classicLines.length > 0) {
      return Array.from(classicLines)
        .map((el) => extractLineTextFromElement(el))
        .join('\n');
    }

    return null;
  }

  findCodeLineElement(doc: Document, lineNumber: number): HTMLElement | null {
    return (
      doc.querySelector<HTMLElement>(`#LC${lineNumber}`) ??
      doc.querySelector<HTMLElement>(`[data-line-number="${lineNumber}"] .react-code-line-contents`) ??
      doc.querySelector<HTMLElement>(`.react-file-line[data-line-number="${lineNumber}"]`) ??
      doc.querySelector<HTMLElement>(`#L${lineNumber}`)
    );
  }

  private formatGitHubSearchQuery(
    location: SourceLocation,
    query: string,
    fileExtension?: string,
  ): string {
    const cleanExt = fileExtension?.replace(/^\./, '').trim();
    const extPart = cleanExt ? ` path:*.${cleanExt}` : '';
    const trimmed = query.trim();

    // Use GitHub Blackbird regex for `extends Foo` / `implements Foo`, Kotlin `: Foo`,
    // and Python `(Foo)` class inheritance so multi-base clauses match too.
    const inheritanceMatch = trimmed.match(/^(extends|implements)\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
    const kotlinColonMatch = trimmed.match(/^:\s*([A-Za-z_$][A-Za-z0-9_$]*)$/);
    const pythonBaseMatch = trimmed.match(/^\(([A-Za-z_][A-Za-z0-9_]*)\)$/);
    const termPart = inheritanceMatch
      ? `/\\b${inheritanceMatch[1]}\\b[^{;]*\\b${inheritanceMatch[2]}\\b/`
      : kotlinColonMatch
        ? `/:[^{;]*\\b${kotlinColonMatch[1]}\\b/`
        : pythonBaseMatch
          ? `/\\bclass\\s+[A-Za-z_][A-Za-z0-9_]*\\([^)]*\\b${pythonBaseMatch[1]}\\b/`
          : `"${trimmed}"`;

    return `repo:${location.owner}/${location.repo}${extPart} ${termPart}`;
  }

  buildSearchPageUrl(location: SourceLocation, query: string): string {
    const q = this.formatGitHubSearchQuery(location, query);
    return `https://github.com/search?q=${encodeURIComponent(q)}&type=code`;
  }

  buildCodeSearchRequest(
    location: SourceLocation,
    query: string,
    fileExtension?: string,
  ): HostCodeSearchRequest {
    const q = this.formatGitHubSearchQuery(location, query, fileExtension);
    return {
      url: `https://github.com/search?q=${encodeURIComponent(q)}&type=code`,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
    };
  }

  parseCodeSearchResponse(
    status: number,
    bodyText: string,
    _location: SourceLocation,
    searchPageUrl?: string,
  ): CodeSearchResult {
    if (status === 401 || status === 403) {
      return { matches: [], authRequired: true, searchPageUrl };
    }
    if (status === 429) {
      return { matches: [], rateLimited: true, searchPageUrl };
    }
    if (status < 200 || status >= 300) {
      return {
        matches: [],
        error: `GitHub code search failed (HTTP ${status}).`,
        searchPageUrl,
      };
    }

    try {
      const data = JSON.parse(bodyText);
      const route = data?.payload?.blackbirdSearchRoute ?? data?.payload ?? data;
      if (route?.logged_in === false) {
        return { matches: [], authRequired: true, searchPageUrl };
      }

      const rawResults = Array.isArray(route?.results) ? route.results : [];
      const matches: CodeSearchFileMatch[] = [];

      for (const item of rawResults) {
        const rawPath = typeof item?.path === 'string' ? item.path.replace(/^\/+/, '') : '';
        if (!rawPath) continue;

        const chunks: CodeSearchChunk[] = [];
        const rawSnippets = Array.isArray(item?.snippets)
          ? item.snippets
          : Array.isArray(item?.term_matches)
            ? item.term_matches
            : [];
        for (const snippet of rawSnippets) {
          const rawLines = Array.isArray(snippet?.lines) ? snippet.lines : [];
          const text = rawLines
            .map((line: unknown) =>
              typeof line === 'string' ? line.replace(/<\/?mark[^>]*>/g, '') : '',
            )
            .join('\n');
          const lineStart =
            typeof snippet?.starting_line_number === 'number' && snippet.starting_line_number > 0
              ? snippet.starting_line_number
              : typeof snippet?.line_number === 'number' && snippet.line_number > 0
                ? snippet.line_number
                : 1;
          if (text) {
            chunks.push({ lineStart, text });
          }
        }

        matches.push({ filePath: rawPath, chunks });
      }

      return { matches, searchPageUrl };
    } catch {
      return {
        matches: [],
        error: 'Could not parse GitHub code search response.',
        searchPageUrl,
      };
    }
  }

  findLineNumberFromTarget(
    target: EventTarget | null,
    doc: Document,
  ): { lineNumber: number; lineElement: HTMLElement; lineText: string } | null {
    if (!target || typeof (target as Node).nodeType !== 'number') {
      return null;
    }

    const targetNode = target as Node;
    let current: HTMLElement | null =
      targetNode.nodeType === 1
        ? (targetNode as HTMLElement)
        : targetNode.parentElement;

    // Walk up from target to find a line container (#LC<num>, data-line-number, etc.)
    while (current && current !== doc.body && current !== doc.documentElement) {
      if (current.id && /^LC(\d+)$/.test(current.id)) {
        const match = current.id.match(/^LC(\d+)$/)!;
        return {
          lineNumber: parseInt(match[1], 10),
          lineElement: current,
          lineText: extractLineTextFromElement(current),
        };
      }

      const dataLine = current.getAttribute?.('data-line-number');
      if (dataLine && /^\d+$/.test(dataLine)) {
        const lineNum = parseInt(dataLine, 10);
        const contentEl =
          doc.querySelector<HTMLElement>(`#LC${lineNum}`) ?? current;
        return {
          lineNumber: lineNum,
          lineElement: contentEl,
          lineText: extractLineTextFromElement(contentEl),
        };
      }

      // Check sibling or child with data-line-number
      if (current.classList?.contains('react-code-line-contents')) {
        const parentRow = current.parentElement;
        const lineNumEl = parentRow?.querySelector('[data-line-number]');
        const numAttr = lineNumEl?.getAttribute('data-line-number');
        if (numAttr && /^\d+$/.test(numAttr)) {
          return {
            lineNumber: parseInt(numAttr, 10),
            lineElement: current,
            lineText: extractLineTextFromElement(current),
          };
        }
      }

      current = current.parentElement;
    }

    return null;
  }
}

export const githubAdapter = new GitHubAdapter();

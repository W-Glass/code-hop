import {
  CodeHostAdapter,
  CodeSearchChunk,
  CodeSearchFileMatch,
  CodeSearchResult,
  HostCodeSearchRequest,
  SourceLocation,
} from '../../core/types';

function normalizeBitbucketLineText(text: string): string {
  return text.replace(/\u00a0/g, ' ').replace(/\r?\n/g, '');
}

function parsePixelTop(el: HTMLElement): number | null {
  const topStyle = el.style?.top;
  if (!topStyle) {
    return null;
  }
  const value = Number.parseFloat(topStyle);
  return Number.isFinite(value) ? value : null;
}

function extractLineNumberFromMarginRow(row: Element): number | null {
  const anchor = row.querySelector<HTMLAnchorElement>(
    'a.line-number[data-line-num], a[data-line-num], a[href^="#lines-"]',
  );
  if (anchor) {
    const dataNum = anchor.getAttribute('data-line-num');
    if (dataNum) {
      const parsed = Number.parseInt(dataNum, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
    const href = anchor.getAttribute('href') ?? '';
    const hrefMatch = href.match(/^#lines-(\d+)/);
    if (hrefMatch) {
      return Number.parseInt(hrefMatch[1], 10);
    }
  }

  const lineNumEl = row.querySelector('.line-numbers');
  if (lineNumEl) {
    const text = (lineNumEl.textContent ?? '').trim();
    if (/^\d+$/.test(text)) {
      return Number.parseInt(text, 10);
    }
  }

  return null;
}

export class BitbucketAdapter implements CodeHostAdapter {
  readonly id = 'bitbucket';

  matchesUrl(url: string): boolean {
    try {
      const parsed = new URL(url);
      return (
        (parsed.hostname === 'bitbucket.org' || parsed.hostname === 'www.bitbucket.org') &&
        /^\/[^/]+\/[^/]+\/src\/[^/]+\/.+/.test(parsed.pathname)
      );
    } catch {
      return false;
    }
  }

  parseCodePageUrl(url: string, _doc?: Document): SourceLocation | null {
    try {
      const parsed = new URL(url);
      if (parsed.hostname !== 'bitbucket.org' && parsed.hostname !== 'www.bitbucket.org') {
        return null;
      }

      const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/src\/(.+)$/);
      if (!match) {
        return null;
      }

      const owner = decodeURIComponent(match[1]);
      const repo = decodeURIComponent(match[2]);
      const refAndPathRaw = match[3].replace(/\/+$/, '');
      if (!refAndPathRaw) {
        return null;
      }

      let line: number | undefined;
      if (parsed.hash) {
        const lineMatch = parsed.hash.match(/^#(?:lines-|L)(\d+)/);
        if (lineMatch) {
          line = Number.parseInt(lineMatch[1], 10);
        }
      }

      const decodedSegments = refAndPathRaw.split('/').map((seg) => decodeURIComponent(seg));
      const decodedFull = decodedSegments.join('/');

      // If ?at=<branch-with-slashes> matches the prefix of refAndPath, split cleanly on it
      const atParam = parsed.searchParams.get('at');
      if (atParam && decodedFull.startsWith(`${atParam}/`)) {
        const filePath = decodedFull.slice(atParam.length + 1);
        if (filePath) {
          return {
            host: this.id,
            owner,
            repo,
            ref: atParam,
            filePath,
            line,
          };
        }
      }

      const firstSlash = refAndPathRaw.indexOf('/');
      if (firstSlash === -1) {
        return null;
      }

      const ref = decodeURIComponent(refAndPathRaw.slice(0, firstSlash));
      const filePath = refAndPathRaw
        .slice(firstSlash + 1)
        .split('/')
        .map((seg) => decodeURIComponent(seg))
        .join('/');

      if (!filePath) {
        return null;
      }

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

  buildRawFileUrl(location: SourceLocation): string {
    const encodedRef = location.ref
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const encodedPath = location.filePath
      .replace(/^\/+/, '')
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `https://bitbucket.org/${encodeURIComponent(location.owner)}/${encodeURIComponent(location.repo)}/raw/${encodedRef}/${encodedPath}`;
  }

  buildBlobUrl(location: SourceLocation): string {
    const encodedRef = location.ref
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const encodedPath = location.filePath
      .replace(/^\/+/, '')
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const base = `https://bitbucket.org/${encodeURIComponent(location.owner)}/${encodeURIComponent(location.repo)}/src/${encodedRef}/${encodedPath}`;
    return location.line !== undefined ? `${base}#lines-${location.line}` : base;
  }

  getCodeLineSelector(): string {
    return '.monaco-editor .view-lines .view-line, .view-line, .code-line';
  }

  extractCodeFromDocument(doc: Document): string | null {
    // Bitbucket Cloud uses a virtualized Monaco editor that only mounts visible viewport lines.
    // Return null so NavigationController fetches the complete raw file instead of indexing a partial slice.
    if (doc.querySelector('.monaco-editor')) {
      return null;
    }

    const legacyLines = doc.querySelectorAll<HTMLElement>('.code-line');
    if (legacyLines.length > 0) {
      return Array.from(legacyLines)
        .map((el) => normalizeBitbucketLineText(el.textContent ?? ''))
        .join('\n');
    }

    return null;
  }

  findCodeLineElement(doc: Document, lineNumber: number): HTMLElement | null {
    const editor = doc.querySelector<HTMLElement>('.monaco-editor');
    if (editor) {
      const marginOverlays = editor.querySelector<HTMLElement>('.margin-view-overlays');
      const viewLinesContainer = editor.querySelector<HTMLElement>('.view-lines');
      if (marginOverlays && viewLinesContainer) {
        const marginRow = this.findMarginRowForLineNumber(marginOverlays, lineNumber);
        if (marginRow) {
          const targetTop = parsePixelTop(marginRow);
          const viewLines = viewLinesContainer.querySelectorAll<HTMLElement>('.view-line');

          if (targetTop !== null) {
            for (let i = 0; i < viewLines.length; i++) {
              const lineTop = parsePixelTop(viewLines[i]);
              if (lineTop !== null && Math.abs(lineTop - targetTop) <= 1.5) {
                return viewLines[i];
              }
            }
          }

          const marginRect = marginRow.getBoundingClientRect();
          if (marginRect.height > 0) {
            for (let i = 0; i < viewLines.length; i++) {
              const lineRect = viewLines[i].getBoundingClientRect();
              if (lineRect.height > 0 && Math.abs(lineRect.top - marginRect.top) <= 2.5) {
                return viewLines[i];
              }
            }
          }
        }
      }
    }

    return doc.querySelector<HTMLElement>(
      `.code-line[data-line-num="${lineNumber}"], [data-line-number="${lineNumber}"].code-line`,
    );
  }

  scrollToLine(doc: Document, win: Window, lineNumber: number): boolean {
    if (!Number.isFinite(lineNumber) || lineNumber < 1) {
      return false;
    }

    const editor = doc.querySelector<HTMLElement>('.monaco-editor');
    if (!editor) {
      const legacyLine = this.findCodeLineElement(doc, lineNumber);
      if (legacyLine && typeof legacyLine.scrollIntoView === 'function') {
        legacyLine.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return true;
      }
      return false;
    }

    const viewLinesContainer = editor.querySelector<HTMLElement>('.view-lines');
    const marginOverlays = editor.querySelector<HTMLElement>('.margin-view-overlays');
    const viewLines = viewLinesContainer
      ? Array.from(viewLinesContainer.querySelectorAll<HTMLElement>('.view-line'))
      : [];

    // 1. Measure Monaco's live line height
    let lineHeight = 18;
    const mountedSamples: Array<{ lineNum: number; el: HTMLElement; topPx: number | null; rect: DOMRect }> = [];
    if (marginOverlays) {
      for (const vl of viewLines) {
        const num = this.resolveLineNumberForViewLine(vl, marginOverlays);
        if (num !== null) {
          mountedSamples.push({
            lineNum: num,
            el: vl,
            topPx: parsePixelTop(vl),
            rect: vl.getBoundingClientRect(),
          });
        }
      }
    }

    if (mountedSamples.length >= 2) {
      const first = mountedSamples[0];
      const second = mountedSamples.find((s) => s.lineNum !== first.lineNum);
      if (second) {
        const lineDelta = second.lineNum - first.lineNum;
        if (first.rect.height > 0 && second.rect.height > 0 && second.rect.top !== first.rect.top) {
          const measured = Math.abs((second.rect.top - first.rect.top) / lineDelta);
          if (measured >= 10 && measured <= 60) {
            lineHeight = measured;
          }
        } else if (first.topPx !== null && second.topPx !== null && second.topPx !== first.topPx) {
          const measured = Math.abs((second.topPx - first.topPx) / lineDelta);
          if (measured >= 10 && measured <= 60) {
            lineHeight = measured;
          }
        }
      }
    } else if (viewLines.length > 0) {
      const hStyle = Number.parseFloat(viewLines[0].style?.height ?? '');
      const hRect = viewLines[0].getBoundingClientRect().height;
      if (Number.isFinite(hStyle) && hStyle >= 10 && hStyle <= 60) {
        lineHeight = hStyle;
      } else if (hRect >= 10 && hRect <= 60) {
        lineHeight = hRect;
      }
    }

    // 2. Compute the target line's viewport Y position (works for both mounted and virtualized lines)
    const mountedTarget = mountedSamples.find((s) => s.lineNum === lineNumber);
    let targetViewportY: number | null = null;
    if (mountedTarget && (mountedTarget.rect.height > 0 || mountedTarget.rect.top !== 0)) {
      targetViewportY = mountedTarget.rect.top;
    } else if (mountedSamples.length > 0) {
      const anchor = mountedSamples[0];
      if (anchor.rect.height > 0 || anchor.rect.top !== 0) {
        targetViewportY = anchor.rect.top + (lineNumber - anchor.lineNum) * lineHeight;
      }
    }

    if (targetViewportY === null && viewLinesContainer) {
      const containerRect = viewLinesContainer.getBoundingClientRect();
      targetViewportY = containerRect.top + (lineNumber - 1) * lineHeight;
    }

    const scrollElementTo = (el: HTMLElement, desiredTop: number) => {
      const clampedTop = Math.max(0, desiredTop);
      if (typeof el.scrollTo === 'function') {
        try {
          el.scrollTo({ top: clampedTop, behavior: 'smooth' });
          return;
        } catch {
          // Fall back to direct assignment
        }
      }
      el.scrollTop = clampedTop;
    };

    // 3. Scroll Monaco's internal scrollable element if it owns the scrollbar
    const monacoScroller = editor.querySelector<HTMLElement>('.monaco-scrollable-element');
    if (monacoScroller && monacoScroller.scrollHeight > monacoScroller.clientHeight + 2) {
      const scrollerRect = monacoScroller.getBoundingClientRect();
      const desiredTop =
        targetViewportY !== null && scrollerRect.height > 0
          ? monacoScroller.scrollTop + (targetViewportY - (scrollerRect.top + scrollerRect.height / 2))
          : (lineNumber - 1) * lineHeight - monacoScroller.clientHeight / 2;
      scrollElementTo(monacoScroller, desiredTop);
      return true;
    }

    // 4. Otherwise walk up ancestors to find Bitbucket's outer scroll container
    let ancestor: HTMLElement | null = editor.parentElement;
    while (ancestor && ancestor !== doc.body && ancestor !== doc.documentElement) {
      if (ancestor.scrollHeight > ancestor.clientHeight + 2) {
        let isScrollable = true;
        if (typeof win.getComputedStyle === 'function') {
          const overflowY = win.getComputedStyle(ancestor).overflowY;
          isScrollable = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
        }
        if (isScrollable) {
          const ancestorRect = ancestor.getBoundingClientRect();
          const desiredTop =
            targetViewportY !== null && ancestorRect.height > 0
              ? ancestor.scrollTop + (targetViewportY - (ancestorRect.top + ancestorRect.height / 2))
              : (lineNumber - 1) * lineHeight - ancestor.clientHeight / 2;
          scrollElementTo(ancestor, desiredTop);
          return true;
        }
      }
      ancestor = ancestor.parentElement;
    }

    // 5. Fallback: scroll the window itself
    const viewportHeight = win.innerHeight || 800;
    const desiredWindowTop =
      targetViewportY !== null
        ? Math.max(0, (win.scrollY || 0) + targetViewportY - viewportHeight / 2)
        : Math.max(0, (lineNumber - 1) * lineHeight - viewportHeight / 2);

    if (typeof win.scrollTo === 'function') {
      try {
        win.scrollTo({ top: desiredWindowTop, behavior: 'smooth' });
      } catch {
        win.scrollTo(0, desiredWindowTop);
      }
      return true;
    }

    return false;
  }

  buildSearchPageUrl(location: SourceLocation, query: string): string {
    const fullQuery = `repo:${location.repo} ${query}`.trim();
    return `https://bitbucket.org/${encodeURIComponent(location.owner)}/workspace/search?q=${encodeURIComponent(fullQuery)}`;
  }

  buildCodeSearchRequest(
    location: SourceLocation,
    query: string,
    fileExtension?: string,
  ): HostCodeSearchRequest {
    const cleanExt = fileExtension?.replace(/^\./, '').trim();
    const filters: Array<Record<string, string>> = [
      { attribute: 'repository', eq: location.repo },
    ];
    if (cleanExt) {
      filters.push({ attribute: 'extension', eq: cleanExt });
    }

    return {
      url: `https://bitbucket.org/!api/2.0/workspaces/${encodeURIComponent(location.owner)}/codesearch`,
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: {
          search_term: query,
          filters: filters.length === 1 ? filters[0] : { and: filters },
        },
        config: {
          max_results: 50,
        },
      }),
    };
  }

  parseCodeSearchResponse(
    status: number,
    bodyText: string,
    location: SourceLocation,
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
        error: `Bitbucket code search failed (HTTP ${status}).`,
        searchPageUrl,
      };
    }

    try {
      const data = JSON.parse(bodyText);
      const matchedFiles = Array.isArray(data?.matched_files) ? data.matched_files : [];
      const matches: CodeSearchFileMatch[] = [];

      for (const item of matchedFiles) {
        const rawPath = typeof item?.path === 'string' ? item.path.replace(/^\/+/, '') : '';
        if (!rawPath) continue;

        const chunks: CodeSearchChunk[] = [];
        const rawChunks = Array.isArray(item?.matched_chunks) ? item.matched_chunks : [];
        for (const chunk of rawChunks) {
          const text = typeof chunk?.source_code === 'string' ? chunk.source_code : '';
          const lineStart =
            typeof chunk?.line_range?.start === 'number' && chunk.line_range.start > 0
              ? chunk.line_range.start
              : 1;
          const matchedLines = Array.isArray(chunk?.matched_line_numbers)
            ? chunk.matched_line_numbers.filter((n: unknown): n is number => typeof n === 'number')
            : undefined;
          if (text) {
            chunks.push({ lineStart, text, matchedLines });
          }
        }

        matches.push({ filePath: rawPath, chunks });
      }

      return { matches, searchPageUrl };
    } catch {
      return {
        matches: [],
        error: 'Could not parse Bitbucket code search response.',
        searchPageUrl,
      };
    }
  }

  findLineNumberFromTarget(
    target: EventTarget | null,
    doc: Document,
  ): { lineNumber: number; lineElement: HTMLElement; lineText: string } | null {
    if (!target) {
      return null;
    }

    const node = target as Node;
    const el = node.nodeType === 3 ? node.parentElement : (node as HTMLElement);
    if (!el || typeof el.closest !== 'function') {
      return null;
    }

    // Monaco editor view-line
    const viewLine = el.closest<HTMLElement>('.view-line');
    if (viewLine) {
      const editor = viewLine.closest<HTMLElement>('.monaco-editor') ?? doc;
      const marginOverlays = editor.querySelector<HTMLElement>('.margin-view-overlays');
      if (marginOverlays) {
        const lineNumber = this.resolveLineNumberForViewLine(viewLine, marginOverlays);
        if (lineNumber !== null) {
          return {
            lineNumber,
            lineElement: viewLine,
            lineText: normalizeBitbucketLineText(viewLine.textContent ?? ''),
          };
        }
      }
      return null;
    }

    // Legacy / non-Monaco fallback
    const codeLine = el.closest<HTMLElement>('.code-line[data-line-num], .code-line[data-line-number]');
    if (codeLine) {
      const rawNum =
        codeLine.getAttribute('data-line-num') ?? codeLine.getAttribute('data-line-number');
      if (rawNum) {
        const lineNumber = Number.parseInt(rawNum, 10);
        if (Number.isFinite(lineNumber) && lineNumber > 0) {
          return {
            lineNumber,
            lineElement: codeLine,
            lineText: normalizeBitbucketLineText(codeLine.textContent ?? ''),
          };
        }
      }
    }

    return null;
  }

  private findMarginRowForLineNumber(
    marginOverlays: HTMLElement,
    lineNumber: number,
  ): HTMLElement | null {
    const directAnchor = marginOverlays.querySelector<HTMLElement>(
      `a.line-number[data-line-num="${lineNumber}"], a[data-line-num="${lineNumber}"], a[href="#lines-${lineNumber}"]`,
    );
    if (directAnchor) {
      let row: HTMLElement | null = directAnchor;
      while (row && row.parentElement !== marginOverlays) {
        row = row.parentElement;
      }
      if (row) {
        return row;
      }
    }

    const children = marginOverlays.children;
    for (let i = 0; i < children.length; i++) {
      const row = children[i] as HTMLElement;
      if (extractLineNumberFromMarginRow(row) === lineNumber) {
        return row;
      }
    }

    return null;
  }

  private resolveLineNumberForViewLine(
    viewLine: HTMLElement,
    marginOverlays: HTMLElement,
  ): number | null {
    const viewTop = parsePixelTop(viewLine);
    const children = marginOverlays.children;

    if (viewTop !== null) {
      for (let i = 0; i < children.length; i++) {
        const row = children[i] as HTMLElement;
        const rowTop = parsePixelTop(row);
        if (rowTop !== null && Math.abs(rowTop - viewTop) <= 1.5) {
          const lineNum = extractLineNumberFromMarginRow(row);
          if (lineNum !== null) {
            return lineNum;
          }
        }
      }
    }

    const viewRect = viewLine.getBoundingClientRect();
    if (viewRect.height > 0) {
      for (let i = 0; i < children.length; i++) {
        const row = children[i] as HTMLElement;
        const rowRect = row.getBoundingClientRect();
        if (rowRect.height > 0 && Math.abs(rowRect.top - viewRect.top) <= 2.5) {
          const lineNum = extractLineNumberFromMarginRow(row);
          if (lineNum !== null) {
            return lineNum;
          }
        }
      }
    }

    return null;
  }
}

export const bitbucketAdapter = new BitbucketAdapter();

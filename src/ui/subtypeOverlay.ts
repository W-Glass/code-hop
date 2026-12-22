import { IndexManager } from '../core/indexManager';
import {
  NavigationTarget,
  SubtypeMatch,
  SubtypeSearchResult,
  SymbolDefinition,
} from '../core/types';

const OVERLAY_ROOT_ID = 'code-hop-subtype-overlay';
const POPOVER_ID = 'code-hop-subtype-popover';
const TRIGGER_CLASS = 'code-hop-subtype-trigger';

export type SubtypeNavigateHandler = (url: string, target: NavigationTarget) => void;

function measureLineTextRightEdge(lineEl: HTMLElement, doc: Document): number | null {
  try {
    const walker = doc.createTreeWalker(lineEl, 4 /* NodeFilter.SHOW_TEXT */);
    let lastNonEmptyNode: Text | null = null;
    let lastNonEmptyOffset = 0;

    let node = walker.nextNode() as Text | null;
    while (node) {
      const value = node.nodeValue ?? '';
      const trimmedEnd = value.replace(/[\s\u00a0]+$/, '');
      if (trimmedEnd.length > 0) {
        lastNonEmptyNode = node;
        lastNonEmptyOffset = trimmedEnd.length;
      }
      node = walker.nextNode() as Text | null;
    }

    if (!lastNonEmptyNode || lastNonEmptyOffset === 0 || typeof doc.createRange !== 'function') {
      return null;
    }

    const range = doc.createRange();
    range.setStart(lastNonEmptyNode, Math.max(0, lastNonEmptyOffset - 1));
    range.setEnd(lastNonEmptyNode, lastNonEmptyOffset);
    const rect = range.getBoundingClientRect();
    return rect.width > 0 || rect.right > 0 ? rect.right : null;
  } catch {
    return null;
  }
}

function getKindBadge(kind: SubtypeMatch['kind']): string {
  switch (kind) {
    case 'interface':
      return 'I';
    case 'enum':
      return 'E';
    case 'record':
      return 'R';
    case 'annotation':
      return '@';
    case 'object':
      return 'O';
    case 'type':
      return 'T';
    default:
      return 'C';
  }
}

export class SubtypeOverlay {
  private readonly indexManager: IndexManager;
  private readonly doc: Document;
  private readonly win: Window;
  private readonly onNavigate: SubtypeNavigateHandler;

  private overlayRoot: HTMLElement | null = null;
  private popoverEl: HTMLElement | null = null;
  private activeSymbol: SymbolDefinition | null = null;
  private searchRequestId = 0;
  private rafId: number | null = null;
  private started = false;

  private readonly boundScheduleReposition: () => void;
  private readonly boundDocClick: (e: MouseEvent) => void;
  private readonly boundKeyDown: (e: KeyboardEvent) => void;

  constructor(
    indexManager: IndexManager,
    doc: Document,
    win: Window,
    onNavigate: SubtypeNavigateHandler,
  ) {
    this.indexManager = indexManager;
    this.doc = doc;
    this.win = win;
    this.onNavigate = onNavigate;

    this.boundScheduleReposition = () => this.scheduleReposition();
    this.boundDocClick = (e: MouseEvent) => this.handleDocumentClick(e);
    this.boundKeyDown = (e: KeyboardEvent) => this.handleKeyDown(e);
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.doc.addEventListener('scroll', this.boundScheduleReposition, true);
    this.win.addEventListener('resize', this.boundScheduleReposition);
    this.doc.addEventListener('click', this.boundDocClick, true);
    this.doc.addEventListener('keydown', this.boundKeyDown, true);
  }

  destroy(): void {
    if (!this.started) {
      return;
    }
    this.started = false;
    this.doc.removeEventListener('scroll', this.boundScheduleReposition, true);
    this.win.removeEventListener('resize', this.boundScheduleReposition);
    this.doc.removeEventListener('click', this.boundDocClick, true);
    this.doc.removeEventListener('keydown', this.boundKeyDown, true);
    if (this.rafId !== null && typeof this.win.cancelAnimationFrame === 'function') {
      this.win.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.closePopover();
    this.clearTriggers();
  }

  refresh(): void {
    this.closePopover();
    this.renderTriggers();
  }

  private scheduleReposition(): void {
    if (this.rafId !== null) {
      return;
    }
    if (typeof this.win.requestAnimationFrame === 'function') {
      this.rafId = this.win.requestAnimationFrame(() => {
        this.rafId = null;
        this.renderTriggers();
      });
    } else {
      this.renderTriggers();
    }
  }

  private getOrCreateOverlayRoot(): HTMLElement {
    if (this.overlayRoot && this.doc.body?.contains(this.overlayRoot)) {
      return this.overlayRoot;
    }
    const existing = this.doc.getElementById(OVERLAY_ROOT_ID);
    if (existing) {
      this.overlayRoot = existing;
      return existing;
    }
    const root = this.doc.createElement('div');
    root.id = OVERLAY_ROOT_ID;
    this.doc.body?.appendChild(root);
    this.overlayRoot = root;
    return root;
  }

  private clearTriggers(): void {
    if (this.overlayRoot) {
      this.overlayRoot.textContent = '';
    }
  }

  renderTriggers(): void {
    const location = this.indexManager.getCurrentLocation();
    const parsedFile = this.indexManager.getCurrentParsedFile();
    if (!location || !parsedFile) {
      this.clearTriggers();
      return;
    }

    const adapter = this.indexManager.getAdapterById(location.host);
    if (!adapter) {
      this.clearTriggers();
      return;
    }

    const typeSymbols = parsedFile.symbols.filter(
      (s) => s.kind === 'class' || s.kind === 'interface',
    );
    if (typeSymbols.length === 0) {
      this.clearTriggers();
      return;
    }

    const root = this.getOrCreateOverlayRoot();
    root.textContent = '';

    const viewportWidth = this.win.innerWidth || 1280;
    const viewportHeight = this.win.innerHeight || 800;

    for (const sym of typeSymbols) {
      const lineEl = adapter.findCodeLineElement(this.doc, sym.line);
      if (!lineEl) {
        continue;
      }

      const lineRect = lineEl.getBoundingClientRect();
      // Skip lines scrolled outside the viewport (allow zero-sized rects in JSDOM tests)
      const hasLayout = lineRect.height > 0 || lineRect.width > 0;
      if (hasLayout && (lineRect.bottom < 0 || lineRect.top > viewportHeight)) {
        continue;
      }

      const btn = this.doc.createElement('button');
      btn.type = 'button';
      btn.className = TRIGGER_CLASS;
      btn.dataset.symbolName = sym.name;
      btn.dataset.symbolLine = String(sym.line);
      const labelText = sym.kind === 'interface' ? 'Implementations' : 'Subclasses';
      btn.textContent = `↳ ${labelText}`;
      btn.title = `Find ${labelText.toLowerCase()} of ${sym.name} in this repository`;

      if (hasLayout) {
        const textRight = measureLineTextRightEdge(lineEl, this.doc);
        const estimatedBtnWidth = sym.kind === 'interface' ? 124 : 92;
        const preferredLeft =
          textRight !== null ? textRight + 12 : Math.max(lineRect.left + 12, lineRect.right - estimatedBtnWidth - 12);
        const maxLeft = Math.min(viewportWidth - estimatedBtnWidth - 12, Math.max(lineRect.right - estimatedBtnWidth - 8, preferredLeft));
        const clampedLeft = Math.max(8, Math.min(preferredLeft, maxLeft));
        const top = Math.max(4, lineRect.top + (lineRect.height - 18) / 2);

        btn.style.left = `${Math.round(clampedLeft)}px`;
        btn.style.top = `${Math.round(top)}px`;
      }

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.openPopoverForSymbol(sym, btn);
      });

      root.appendChild(btn);
    }
  }

  async openPopoverForSymbol(symbol: SymbolDefinition, anchorEl: HTMLElement): Promise<void> {
    if (
      this.popoverEl &&
      this.activeSymbol?.name === symbol.name &&
      this.activeSymbol?.line === symbol.line
    ) {
      this.closePopover();
      return;
    }

    this.activeSymbol = symbol;
    const reqId = ++this.searchRequestId;
    const popover = this.getOrCreatePopover();

    this.renderPopoverLoading(popover, symbol);
    this.positionPopover(popover, anchorEl);
    popover.style.display = 'block';

    const result = await this.indexManager.findSubtypes(symbol);
    if (reqId !== this.searchRequestId || !this.popoverEl) {
      return;
    }

    this.renderPopoverResult(popover, symbol, result);
    this.positionPopover(popover, anchorEl);
  }

  closePopover(): void {
    this.activeSymbol = null;
    this.searchRequestId++;
    if (this.popoverEl) {
      this.popoverEl.style.display = 'none';
      this.popoverEl.textContent = '';
    }
  }

  private getOrCreatePopover(): HTMLElement {
    if (this.popoverEl && this.doc.body?.contains(this.popoverEl)) {
      return this.popoverEl;
    }
    const existing = this.doc.getElementById(POPOVER_ID);
    if (existing) {
      this.popoverEl = existing;
      return existing;
    }
    const el = this.doc.createElement('div');
    el.id = POPOVER_ID;
    el.setAttribute('role', 'dialog');
    this.doc.body?.appendChild(el);
    this.popoverEl = el;
    return el;
  }

  private positionPopover(popover: HTMLElement, anchorEl: HTMLElement): void {
    const anchorRect = anchorEl.getBoundingClientRect();
    const viewportWidth = this.win.innerWidth || 1280;
    const viewportHeight = this.win.innerHeight || 800;
    const popoverWidth = 420;
    const popoverMaxHeight = 320;

    let left = anchorRect.left;
    if (left + popoverWidth > viewportWidth - 12) {
      left = Math.max(12, viewportWidth - popoverWidth - 12);
    }

    let top = anchorRect.bottom + 6;
    if (top + popoverMaxHeight > viewportHeight - 12 && anchorRect.top > popoverMaxHeight) {
      top = Math.max(12, anchorRect.top - popoverMaxHeight - 6);
    }

    popover.style.left = `${Math.round(Math.max(8, left))}px`;
    popover.style.top = `${Math.round(Math.max(8, top))}px`;
  }

  private buildPopoverHeader(symbol: SymbolDefinition, countText?: string): HTMLElement {
    const header = this.doc.createElement('div');
    header.className = 'code-hop-popover-header';

    const title = this.doc.createElement('span');
    title.className = 'code-hop-popover-title';
    const headingPrefix = symbol.kind === 'interface' ? 'Implementations of' : 'Subclasses of';
    title.textContent = countText
      ? `${headingPrefix} ${symbol.name} (${countText})`
      : `${headingPrefix} ${symbol.name}`;

    const closeBtn = this.doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'code-hop-popover-close';
    closeBtn.textContent = '×';
    closeBtn.title = 'Close';
    closeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.closePopover();
    });

    header.appendChild(title);
    header.appendChild(closeBtn);
    return header;
  }

  private renderPopoverLoading(popover: HTMLElement, symbol: SymbolDefinition): void {
    popover.textContent = '';
    popover.appendChild(this.buildPopoverHeader(symbol));

    const body = this.doc.createElement('div');
    body.className = 'code-hop-popover-status';
    body.textContent = 'Searching repository...';
    popover.appendChild(body);
  }

  private renderPopoverResult(
    popover: HTMLElement,
    symbol: SymbolDefinition,
    result: SubtypeSearchResult,
  ): void {
    popover.textContent = '';
    const countLabel =
      result.subtypes.length > 0 ? String(result.subtypes.length) : undefined;
    popover.appendChild(this.buildPopoverHeader(symbol, countLabel));

    const currentPath = this.indexManager.getCurrentLocation()?.filePath.replace(/^\/+/, '') ?? '';

    if (result.subtypes.length > 0) {
      const list = this.doc.createElement('div');
      list.className = 'code-hop-popover-list';

      for (const match of result.subtypes) {
        const item = this.doc.createElement('button');
        item.type = 'button';
        item.className = 'code-hop-popover-item';

        const topRow = this.doc.createElement('div');
        topRow.className = 'code-hop-popover-item-top';

        const badge = this.doc.createElement('span');
        badge.className = `code-hop-kind-badge code-hop-kind-${match.kind}`;
        badge.textContent = getKindBadge(match.kind);

        const nameEl = this.doc.createElement('span');
        nameEl.className = 'code-hop-popover-item-name';
        nameEl.textContent = match.name;

        const relEl = this.doc.createElement('span');
        relEl.className = 'code-hop-popover-item-rel';
        relEl.textContent = match.relation;

        topRow.appendChild(badge);
        topRow.appendChild(nameEl);
        topRow.appendChild(relEl);

        const pathRow = this.doc.createElement('div');
        pathRow.className = 'code-hop-popover-item-path';
        pathRow.textContent = `${match.filePath}:${match.location.line ?? 1}`;

        item.appendChild(topRow);
        item.appendChild(pathRow);

        item.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.closePopover();
          const isSameFile = match.filePath === currentPath;
          this.onNavigate(match.url, {
            location: match.location,
            url: match.url,
            symbolName: match.name,
            symbolKind: match.kind,
            description: `${match.name} (${match.filePath}:${match.location.line ?? 1})`,
            isSameFile,
          });
        });

        list.appendChild(item);
      }

      popover.appendChild(list);
    }

    if (result.authRequired) {
      const hostName =
        this.indexManager.getCurrentLocation()?.host === 'bitbucket' ? 'Bitbucket' : 'GitHub';
      this.appendStatusMessage(
        popover,
        result.subtypes.length > 0
          ? `Sign in to ${hostName} to also search other files in this repository.`
          : `Sign in to ${hostName} to search subclasses across this repository.`,
        result.searchPageUrl,
      );
    } else if (result.rateLimited) {
      this.appendStatusMessage(
        popover,
        'Code search is temporarily rate-limited. Try again shortly.',
        result.searchPageUrl,
      );
    } else if (result.error && result.subtypes.length === 0) {
      this.appendStatusMessage(popover, result.error, result.searchPageUrl);
    } else if (result.subtypes.length === 0) {
      this.appendStatusMessage(
        popover,
        'No subclasses found in this repository.',
        result.searchPageUrl,
      );
    }
  }

  private appendStatusMessage(
    popover: HTMLElement,
    message: string,
    searchPageUrl?: string,
  ): void {
    const statusEl = this.doc.createElement('div');
    statusEl.className = 'code-hop-popover-status';
    statusEl.textContent = message;

    if (searchPageUrl) {
      const link = this.doc.createElement('a');
      link.className = 'code-hop-popover-link';
      link.href = searchPageUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Open code search ↗';
      statusEl.appendChild(this.doc.createElement('br'));
      statusEl.appendChild(link);
    }

    popover.appendChild(statusEl);
  }

  private handleDocumentClick(event: MouseEvent): void {
    if (!this.popoverEl || this.popoverEl.style.display === 'none') {
      return;
    }
    const target = event.target as Node | null;
    if (!target) {
      return;
    }
    if (this.popoverEl.contains(target)) {
      return;
    }
    if (this.overlayRoot && this.overlayRoot.contains(target)) {
      return;
    }
    this.closePopover();
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.popoverEl && this.popoverEl.style.display !== 'none') {
      this.closePopover();
    }
  }
}

import { IndexManager } from '../core/indexManager';
import { NavigationTarget } from '../core/types';
import { resolveCodePositionFromMouseEvent } from './domPosition';

const STYLE_ELEMENT_ID = 'code-hop-styles';
const TOOLTIP_ELEMENT_ID = 'code-hop-tooltip';
const ACTIVE_TOKEN_CLASS = 'code-hop-active-token';
const ACTIVE_BODY_CLASS = 'code-hop-has-active-token';
const TARGET_LINE_FLASH_CLASS = 'code-hop-target-line-flash';

export type NavigateCallback = (url: string, target: NavigationTarget) => void;

export class NavigationController {
  private readonly indexManager: IndexManager;
  private readonly doc: Document;
  private readonly win: Window;
  private readonly navigateCallback: NavigateCallback;

  private activeElement: HTMLElement | null = null;
  private activeTarget: NavigationTarget | null = null;
  private flashedLineElement: HTMLElement | null = null;
  private flashTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private tooltipEl: HTMLElement | null = null;
  private lastIndexedUrl = '';
  private indexingPromise: Promise<boolean> | null = null;
  private hoverRequestId = 0;
  private lastHoverKey = '';

  private readonly boundMouseMove: (e: MouseEvent) => void;
  private readonly boundMouseDown: (e: MouseEvent) => void;
  private readonly boundClick: (e: MouseEvent) => void;
  private readonly boundKeyUp: (e: KeyboardEvent) => void;
  private readonly boundBlur: () => void;

  constructor(
    indexManager: IndexManager,
    doc: Document = document,
    win: Window = window,
    navigateCallback?: NavigateCallback,
  ) {
    this.indexManager = indexManager;
    this.doc = doc;
    this.win = win;
    this.navigateCallback =
      navigateCallback ??
      ((url: string, target: NavigationTarget) => {
        if (target.isSameFile && target.location.line) {
          const targetHash = `#L${target.location.line}`;
          const oldUrl = this.win.location.href;
          this.win.location.hash = targetHash;
          try {
            if (typeof HashChangeEvent !== 'undefined') {
              this.win.dispatchEvent(
                new HashChangeEvent('hashchange', {
                  oldURL: oldUrl,
                  newURL: this.win.location.href,
                }),
              );
            }
          } catch {
            // Ignore HashChangeEvent dispatch errors in non-browser test environments
          }
          const adapter = this.indexManager.getAdapterById(target.location.host);
          const lineEl = adapter?.findCodeLineElement(this.doc, target.location.line);
          if (lineEl) {
            if (typeof lineEl.scrollIntoView === 'function') {
              lineEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            this.flashTargetLine(lineEl);
          }
        } else {
          this.win.location.assign(url);
        }
      });

    this.boundMouseMove = (e) => void this.handleMouseMove(e);
    this.boundMouseDown = (e) => this.handleMouseDown(e);
    this.boundClick = (e) => void this.handleClick(e);
    this.boundKeyUp = (e) => this.handleKeyUp(e);
    this.boundBlur = () => {
      this.lastHoverKey = '';
      this.clearActiveHighlight();
    };
  }

  start(): void {
    this.injectStyles();
    this.doc.addEventListener('mousemove', this.boundMouseMove, true);
    this.doc.addEventListener('mousedown', this.boundMouseDown, true);
    this.doc.addEventListener('click', this.boundClick, true);
    this.doc.addEventListener('keyup', this.boundKeyUp, true);
    this.win.addEventListener('blur', this.boundBlur);
    void this.refreshPageIndex();
  }

  stop(): void {
    this.doc.removeEventListener('mousemove', this.boundMouseMove, true);
    this.doc.removeEventListener('mousedown', this.boundMouseDown, true);
    this.doc.removeEventListener('click', this.boundClick, true);
    this.doc.removeEventListener('keyup', this.boundKeyUp, true);
    this.win.removeEventListener('blur', this.boundBlur);
    this.clearActiveHighlight();
    if (this.flashTimeoutId !== null) {
      clearTimeout(this.flashTimeoutId);
      this.flashTimeoutId = null;
    }
  }

  async refreshPageIndex(force = false): Promise<boolean> {
    const currentUrl = this.win.location.href;
    const urlWithoutHash = currentUrl.split('#')[0];
    if (!force && urlWithoutHash === this.lastIndexedUrl && this.indexManager.getCurrentParsedFile()) {
      return true;
    }

    if (!force && this.indexingPromise && urlWithoutHash === this.lastIndexedUrl) {
      return this.indexingPromise;
    }

    const adapter = this.indexManager.getAdapterForUrl(currentUrl);
    if (!adapter) {
      return false;
    }

    const location = adapter.parseCodePageUrl(currentUrl, this.doc);
    if (!location) {
      return false;
    }

    const analyzer = this.indexManager.getAnalyzerForFile(location.filePath);
    if (!analyzer) {
      return false;
    }

    const content = adapter.extractCodeFromDocument(this.doc, location.filePath);
    if (!content) {
      return false;
    }

    this.lastIndexedUrl = urlWithoutHash;
    this.lastHoverKey = '';
    this.indexingPromise = (async () => {
      try {
        await this.indexManager.indexCurrentFile(location, content);
        return true;
      } finally {
        this.indexingPromise = null;
      }
    })();

    return this.indexingPromise;
  }

  private flashTargetLine(lineEl: HTMLElement): void {
    if (this.flashedLineElement) {
      this.flashedLineElement.classList.remove(TARGET_LINE_FLASH_CLASS);
    }
    if (this.flashTimeoutId !== null) {
      clearTimeout(this.flashTimeoutId);
    }
    this.flashedLineElement = lineEl;
    lineEl.classList.add(TARGET_LINE_FLASH_CLASS);
    this.flashTimeoutId = setTimeout(() => {
      lineEl.classList.remove(TARGET_LINE_FLASH_CLASS);
      if (this.flashedLineElement === lineEl) {
        this.flashedLineElement = null;
      }
      this.flashTimeoutId = null;
    }, 1600);
  }

  private injectStyles(): void {
    if (this.doc.getElementById(STYLE_ELEMENT_ID)) {
      return;
    }

    const style = this.doc.createElement('style');
    style.id = STYLE_ELEMENT_ID;
    style.textContent = `
      .${ACTIVE_TOKEN_CLASS} {
        text-decoration: underline !important;
        text-decoration-color: #2f81f7 !important;
        text-decoration-thickness: 2px !important;
        cursor: pointer !important;
        color: #2f81f7 !important;
      }
      body.${ACTIVE_BODY_CLASS} textarea#read-only-cursor-text-area,
      body.${ACTIVE_BODY_CLASS} .react-code-lines {
        cursor: pointer !important;
      }
      .${TARGET_LINE_FLASH_CLASS} {
        background-color: rgba(47, 129, 247, 0.28) !important;
        border-radius: 3px;
        transition: background-color 0.4s ease;
      }
      #${TOOLTIP_ELEMENT_ID} {
        position: fixed;
        z-index: 2147483647;
        background: #1f2328;
        color: #f0f6fc;
        border: 1px solid #3d444d;
        border-radius: 6px;
        padding: 4px 8px;
        font-family: ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, Liberation Mono, monospace;
        font-size: 12px;
        line-height: 1.4;
        pointer-events: none;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
        white-space: nowrap;
        display: none;
      }
    `;
    (this.doc.head ?? this.doc.documentElement).appendChild(style);
  }

  private getOrCreateTooltip(): HTMLElement {
    if (this.tooltipEl && this.doc.body.contains(this.tooltipEl)) {
      return this.tooltipEl;
    }
    const existing = this.doc.getElementById(TOOLTIP_ELEMENT_ID);
    if (existing) {
      this.tooltipEl = existing;
      return existing;
    }
    const el = this.doc.createElement('div');
    el.id = TOOLTIP_ELEMENT_ID;
    this.doc.body.appendChild(el);
    this.tooltipEl = el;
    return el;
  }

  private showTooltip(text: string, clientX: number, clientY: number): void {
    const tooltip = this.getOrCreateTooltip();
    tooltip.textContent = `Go to ${text}`;
    tooltip.style.left = `${Math.max(8, clientX + 12)}px`;
    tooltip.style.top = `${Math.max(8, clientY - 28)}px`;
    tooltip.style.display = 'block';
  }

  private clearActiveHighlight(): void {
    if (this.activeElement) {
      this.activeElement.classList.remove(ACTIVE_TOKEN_CLASS);
      this.activeElement = null;
    }
    this.activeTarget = null;
    this.doc.body?.classList.remove(ACTIVE_BODY_CLASS);
    if (this.tooltipEl) {
      this.tooltipEl.style.display = 'none';
    }
  }

  private handleKeyUp(event: KeyboardEvent): void {
    if (event.key === 'Control' || event.key === 'Meta') {
      this.lastHoverKey = '';
      this.clearActiveHighlight();
    }
  }

  private handleMouseDown(event: MouseEvent): void {
    if (!event.ctrlKey && !event.metaKey) {
      return;
    }
    if (event.button !== 0) {
      return;
    }
    if (this.activeTarget || this.hasTokenAtMouseEventSync(event)) {
      event.stopPropagation();
    }
  }

  async handleMouseMove(event: MouseEvent): Promise<void> {
    if (!event.ctrlKey && !event.metaKey) {
      this.lastHoverKey = '';
      if (this.activeElement || this.activeTarget) {
        this.clearActiveHighlight();
      }
      return;
    }

    const hoverKey = this.getHoverTokenKeySync(event);
    if (hoverKey && hoverKey === this.lastHoverKey) {
      if (this.activeTarget) {
        this.showTooltip(this.activeTarget.description, event.clientX, event.clientY);
      }
      return;
    }

    const requestId = ++this.hoverRequestId;
    const resolved = await this.resolveFromMouseEvent(event);
    if (requestId !== this.hoverRequestId) {
      return;
    }

    this.lastHoverKey = hoverKey;

    if (!resolved) {
      this.clearActiveHighlight();
      return;
    }

    if (this.activeElement && this.activeElement !== resolved.tokenElement) {
      this.activeElement.classList.remove(ACTIVE_TOKEN_CLASS);
    }

    this.activeElement = resolved.tokenElement;
    this.activeElement.classList.add(ACTIVE_TOKEN_CLASS);
    this.doc.body?.classList.add(ACTIVE_BODY_CLASS);
    this.activeTarget = resolved.target;
    this.showTooltip(resolved.target.description, event.clientX, event.clientY);
  }

  async handleClick(event: MouseEvent): Promise<boolean> {
    if (!event.ctrlKey && !event.metaKey) {
      return false;
    }
    if (event.button !== 0) {
      return false;
    }

    // Synchronously prevent GitHub's overlay or the browser from consuming Ctrl+Click
    // before any async step yields control of the event dispatch loop.
    const hasSyncCandidate = Boolean(this.activeTarget) || this.hasTokenAtMouseEventSync(event);
    if (hasSyncCandidate) {
      event.preventDefault();
      event.stopPropagation();
    }

    const resolved = await this.resolveFromMouseEvent(event);
    if (!resolved) {
      return false;
    }

    if (!hasSyncCandidate) {
      event.preventDefault();
      event.stopPropagation();
    }

    this.clearActiveHighlight();
    this.navigateCallback(resolved.target.url, resolved.target);
    return true;
  }

  private getHoverTokenKeySync(event: MouseEvent): string {
    const location = this.indexManager.getCurrentLocation();
    const parsedFile = this.indexManager.getCurrentParsedFile();
    if (!location || !parsedFile) {
      return '';
    }

    const adapter = this.indexManager.getAdapterById(location.host);
    const analyzer = this.indexManager.getAnalyzerForFile(location.filePath);
    if (!adapter || !analyzer) {
      return '';
    }

    const pos = resolveCodePositionFromMouseEvent(event, this.doc, adapter, parsedFile.lines);
    if (!pos) {
      return '';
    }

    const tokenCtx = analyzer.extractTokenContext(pos.lineText, pos.column, pos.lineNumber);
    if (!tokenCtx) {
      return '';
    }

    return `${pos.lineNumber}:${tokenCtx.column}:${tokenCtx.token}`;
  }

  private hasTokenAtMouseEventSync(event: MouseEvent): boolean {
    const location = this.indexManager.getCurrentLocation();
    const parsedFile = this.indexManager.getCurrentParsedFile();
    if (!location || !parsedFile) {
      return false;
    }

    const adapter = this.indexManager.getAdapterById(location.host);
    const analyzer = this.indexManager.getAnalyzerForFile(location.filePath);
    if (!adapter || !analyzer) {
      return false;
    }

    const pos = resolveCodePositionFromMouseEvent(event, this.doc, adapter, parsedFile.lines);
    if (!pos) {
      return false;
    }

    const tokenCtx = analyzer.extractTokenContext(pos.lineText, pos.column, pos.lineNumber);
    return tokenCtx !== null && !tokenCtx.isPackageLine;
  }

  private async resolveFromMouseEvent(
    event: MouseEvent,
  ): Promise<{ target: NavigationTarget; tokenElement: HTMLElement } | null> {
    const ready = await this.refreshPageIndex();
    if (!ready) {
      return null;
    }

    const location = this.indexManager.getCurrentLocation();
    const parsedFile = this.indexManager.getCurrentParsedFile();
    if (!location || !parsedFile) {
      return null;
    }

    const adapter = this.indexManager.getAdapterById(location.host);
    const analyzer = this.indexManager.getAnalyzerForFile(location.filePath);
    if (!adapter || !analyzer) {
      return null;
    }

    const pos = resolveCodePositionFromMouseEvent(event, this.doc, adapter, parsedFile.lines);
    if (!pos) {
      return null;
    }

    const tokenCtx = analyzer.extractTokenContext(pos.lineText, pos.column, pos.lineNumber);
    if (!tokenCtx) {
      return null;
    }

    const target = await this.indexManager.resolveTokenNavigation(tokenCtx);
    if (!target) {
      return null;
    }

    return {
      target,
      tokenElement: pos.tokenElement,
    };
  }
}

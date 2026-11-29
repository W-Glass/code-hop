import { IndexManager } from '../core/indexManager';
import { NavigationTarget } from '../core/types';
import { resolveCodePositionFromMouseEvent } from './domPosition';
import { SubtypeOverlay } from './subtypeOverlay';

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
  private readonly subtypeOverlay: SubtypeOverlay;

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
          let targetHash = `#L${target.location.line}`;
          try {
            const parsedTargetUrl = new URL(url);
            if (parsedTargetUrl.hash) {
              targetHash = parsedTargetUrl.hash;
            }
          } catch {
            // Keep default hash format if URL cannot be parsed
          }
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
          const targetLine = target.location.line;
          const customScrolled = adapter?.scrollToLine?.(this.doc, this.win, targetLine) ?? false;
          const lineEl = adapter?.findCodeLineElement(this.doc, targetLine);
          if (lineEl) {
            if (!customScrolled && typeof lineEl.scrollIntoView === 'function') {
              lineEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            this.flashTargetLine(lineEl);
          } else if (adapter) {
            // On virtualized viewers (such as Bitbucket's Monaco editor), scrolling
            // mounts the target line asynchronously after the scroll settles.
            const flashAttempts = [150, 350, 650];
            for (const delayMs of flashAttempts) {
              setTimeout(() => {
                const delayedLineEl = adapter.findCodeLineElement(this.doc, targetLine);
                if (delayedLineEl) {
                  this.flashTargetLine(delayedLineEl);
                }
              }, delayMs);
            }
          }
        } else {
          this.win.location.assign(url);
        }
      });

    this.subtypeOverlay = new SubtypeOverlay(
      this.indexManager,
      this.doc,
      this.win,
      this.navigateCallback,
    );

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
    this.subtypeOverlay.start();
    this.doc.addEventListener('mousemove', this.boundMouseMove, true);
    this.doc.addEventListener('mousedown', this.boundMouseDown, true);
    this.doc.addEventListener('click', this.boundClick, true);
    this.doc.addEventListener('keyup', this.boundKeyUp, true);
    this.win.addEventListener('blur', this.boundBlur);
    void this.refreshPageIndex();
  }

  stop(): void {
    this.subtypeOverlay.destroy();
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
    if (!force && this.indexingPromise && urlWithoutHash === this.lastIndexedUrl) {
      return this.indexingPromise;
    }

    if (!force && urlWithoutHash === this.lastIndexedUrl && this.indexManager.getCurrentParsedFile()) {
      this.subtypeOverlay.renderTriggers();
      return true;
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

    const domContent = adapter.extractCodeFromDocument(this.doc, location.filePath);

    this.lastIndexedUrl = urlWithoutHash;
    this.lastHoverKey = '';
    this.indexingPromise = (async () => {
      try {
        const content = domContent ?? (await this.indexManager.fetchFileContent(location));
        if (!content) {
          if (this.lastIndexedUrl === urlWithoutHash) {
            this.lastIndexedUrl = '';
          }
          return false;
        }
        await this.indexManager.indexCurrentFile(location, content);
        this.subtypeOverlay.refresh();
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
      body.${ACTIVE_BODY_CLASS} .react-code-lines,
      body.${ACTIVE_BODY_CLASS} .monaco-editor .view-lines,
      body.${ACTIVE_BODY_CLASS} .monaco-editor .view-line,
      body.${ACTIVE_BODY_CLASS} .monaco-editor textarea.inputarea {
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
      #code-hop-subtype-overlay {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2147483640;
      }
      .code-hop-subtype-trigger {
        position: fixed;
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 3px;
        height: 18px;
        padding: 0 7px;
        border-radius: 999px;
        border: 1px solid rgba(47, 129, 247, 0.45);
        background: rgba(31, 35, 40, 0.88);
        color: #79c0ff;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
        font-size: 11px;
        font-weight: 500;
        line-height: 1;
        cursor: pointer;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
        transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
      }
      .code-hop-subtype-trigger:hover {
        background: #2f81f7;
        border-color: #2f81f7;
        color: #ffffff;
      }
      #code-hop-subtype-popover {
        position: fixed;
        z-index: 2147483646;
        width: 420px;
        max-width: calc(100vw - 24px);
        max-height: 320px;
        overflow: hidden;
        display: none;
        background: #161b22;
        color: #e6edf3;
        border: 1px solid #30363d;
        border-radius: 8px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
        font-size: 12px;
      }
      .code-hop-popover-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 8px 10px;
        border-bottom: 1px solid #30363d;
        background: #1f242c;
      }
      .code-hop-popover-title {
        font-weight: 600;
        color: #f0f6fc;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .code-hop-popover-close {
        background: transparent;
        border: none;
        color: #8b949e;
        font-size: 16px;
        line-height: 1;
        cursor: pointer;
        padding: 0 4px;
      }
      .code-hop-popover-close:hover {
        color: #f0f6fc;
      }
      .code-hop-popover-list {
        max-height: 268px;
        overflow-y: auto;
        padding: 4px 0;
      }
      .code-hop-popover-item {
        display: block;
        width: 100%;
        text-align: left;
        background: transparent;
        border: none;
        padding: 6px 10px;
        color: #e6edf3;
        cursor: pointer;
      }
      .code-hop-popover-item:hover {
        background: rgba(56, 139, 253, 0.16);
      }
      .code-hop-popover-item-top {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .code-hop-kind-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 16px;
        height: 16px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 700;
        font-family: ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, monospace;
        background: #1f6feb;
        color: #ffffff;
        flex-shrink: 0;
      }
      .code-hop-kind-interface {
        background: #238636;
      }
      .code-hop-kind-enum {
        background: #9e6a03;
      }
      .code-hop-kind-record {
        background: #8957e5;
      }
      .code-hop-popover-item-name {
        font-weight: 600;
        color: #f0f6fc;
      }
      .code-hop-popover-item-rel {
        font-size: 11px;
        color: #8b949e;
      }
      .code-hop-popover-item-path {
        margin-top: 2px;
        padding-left: 22px;
        font-family: ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, monospace;
        font-size: 11px;
        color: #8b949e;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .code-hop-popover-status {
        padding: 12px 12px;
        color: #8b949e;
        line-height: 1.5;
      }
      .code-hop-popover-link {
        display: inline-block;
        margin-top: 6px;
        color: #58a6ff;
        text-decoration: none;
        font-weight: 500;
      }
      .code-hop-popover-link:hover {
        text-decoration: underline;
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

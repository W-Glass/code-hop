import { CodeHostAdapter } from '../core/types';

export interface HitCodePosition {
  lineNumber: number;
  column: number;
  lineText: string;
  lineElement: HTMLElement;
  tokenElement: HTMLElement;
}

interface LineTextSegment {
  node: Node;
  text: string;
  startOffset: number;
  isDataAttribute: boolean;
}

function collectLineTextSegments(lineElement: HTMLElement): LineTextSegment[] {
  const segments: LineTextSegment[] = [];
  let offset = 0;

  const walk = (node: Node) => {
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i];
      if (child.nodeType === 3) {
        const text = (child.textContent ?? '').replace(/\r?\n/g, '');
        if (text.length > 0) {
          segments.push({
            node: child,
            text,
            startOffset: offset,
            isDataAttribute: false,
          });
          offset += text.length;
        }
      } else if (child.nodeType === 1) {
        const el = child as HTMLElement;
        const codeText = el.getAttribute?.('data-code-text');
        if (codeText !== null && codeText !== undefined) {
          const clean = codeText.replace(/\r?\n/g, '');
          if (clean.length > 0) {
            segments.push({
              node: el,
              text: clean,
              startOffset: offset,
              isDataAttribute: true,
            });
            offset += clean.length;
          }
        } else {
          walk(el);
        }
      }
    }
  };

  walk(lineElement);
  return segments;
}

/**
 * Computes the character offset of `targetNode` + `nodeOffset` relative to `rootElement`'s code text.
 */
export function getTextOffsetInElement(
  rootElement: HTMLElement,
  targetNode: Node,
  nodeOffset: number,
): number | null {
  const segments = collectLineTextSegments(rootElement);

  // If targetNode is an Element (e.g. caretPositionFromPoint returned an element and child index)
  if (targetNode.nodeType === 1) {
    const el = targetNode as HTMLElement;
    if (el === rootElement && nodeOffset >= 0 && nodeOffset < el.childNodes.length) {
      const targetChild = el.childNodes[nodeOffset];
      for (const seg of segments) {
        if (seg.node === targetChild || targetChild.contains(seg.node)) {
          return seg.startOffset;
        }
      }
    }
    for (const seg of segments) {
      if (seg.node === el || el.contains(seg.node)) {
        return seg.startOffset;
      }
    }
    return null;
  }

  for (const seg of segments) {
    if (seg.node === targetNode) {
      return seg.startOffset + Math.max(0, Math.min(seg.text.length, nodeOffset));
    }
  }

  return null;
}

function findCodeLineAtPoint(
  doc: Document,
  adapter: CodeHostAdapter,
  clientX: number,
  clientY: number,
): { lineNumber: number; lineElement: HTMLElement; lineText: string } | null {
  const selector =
    adapter.getCodeLineSelector?.() ??
    '.react-file-line, .react-code-line-contents, td.blob-code-inner, [id^="LC"]';
  const candidates = doc.querySelectorAll<HTMLElement>(selector);
  if (candidates.length === 0) {
    return null;
  }

  let closestMatch: {
    el: HTMLElement;
    verticalDist: number;
  } | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      continue;
    }
    if (clientX < rect.left - 8 || clientX > rect.right + 8) {
      continue;
    }
    if (clientY >= rect.top && clientY <= rect.bottom) {
      const found = adapter.findLineNumberFromTarget(el, doc);
      if (found) {
        return found;
      }
    }
    const dist =
      clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    if (dist <= 4 && (!closestMatch || dist < closestMatch.verticalDist)) {
      closestMatch = { el, verticalDist: dist };
    }
  }

  if (closestMatch) {
    return adapter.findLineNumberFromTarget(closestMatch.el, doc);
  }

  return null;
}

function findDeepestTokenElementAtPoint(
  lineElement: HTMLElement,
  clientX: number,
  clientY: number,
): HTMLElement {
  const descendants = lineElement.querySelectorAll<HTMLElement>('*');
  let matched: HTMLElement | null = null;

  for (let i = 0; i < descendants.length; i++) {
    const el = descendants[i];
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      continue;
    }
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top - 2 &&
      clientY <= rect.bottom + 2
    ) {
      matched = el;
    }
  }

  if (!matched) {
    return lineElement;
  }

  // If matched is a chunked [data-code-text] span inside a syntax token span (e.g. span.pl-en),
  // return the outer syntax span so the entire identifier is highlighted.
  if (
    matched.hasAttribute('data-code-text') &&
    matched.parentElement &&
    matched.parentElement !== lineElement &&
    lineElement.contains(matched.parentElement)
  ) {
    return matched.parentElement;
  }

  return matched;
}

function resolveColumnByRangeGeometry(
  doc: Document,
  segments: LineTextSegment[],
  clientX: number,
): number | null {
  if (typeof doc.createRange !== 'function' || segments.length === 0) {
    return null;
  }

  const range = doc.createRange();
  for (const seg of segments) {
    if (seg.isDataAttribute) {
      const el = seg.node as HTMLElement;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && clientX >= rect.left && clientX <= rect.right) {
        const ratio = Math.max(0, Math.min(0.999, (clientX - rect.left) / rect.width));
        return seg.startOffset + Math.floor(ratio * seg.text.length);
      }
      continue;
    }

    try {
      range.selectNodeContents(seg.node);
      const segRect = range.getBoundingClientRect();
      if (segRect.width <= 0 || clientX < segRect.left || clientX > segRect.right) {
        continue;
      }

      for (let i = 0; i < seg.text.length; i++) {
        range.setStart(seg.node, i);
        range.setEnd(seg.node, i + 1);
        const charRect = range.getBoundingClientRect();
        if (charRect.width > 0 && clientX >= charRect.left && clientX <= charRect.right) {
          return seg.startOffset + i;
        }
      }

      const ratio = Math.max(0, Math.min(0.999, (clientX - segRect.left) / segRect.width));
      return seg.startOffset + Math.floor(ratio * seg.text.length);
    } catch {
      // Ignore range errors and continue
    }
  }

  return null;
}

/**
 * Resolves the code line number, 0-based column offset, and token DOM element
 * under a mouse event. Supports GitHub's `[inert]` / `pointer-events: none`
 * code layers underneath `textarea#read-only-cursor-text-area` in Firefox and Chrome.
 */
export function resolveCodePositionFromMouseEvent(
  event: MouseEvent,
  doc: Document,
  adapter: CodeHostAdapter,
  fullFileLines?: string[],
): HitCodePosition | null {
  const elements: Node[] =
    typeof doc.elementsFromPoint === 'function'
      ? [...doc.elementsFromPoint(event.clientX, event.clientY)]
      : [];

  const targetNode = event.target as Node | null;
  if (targetNode && typeof targetNode.nodeType === 'number' && !elements.includes(targetNode)) {
    elements.unshift(targetNode);
  }

  let lineInfo: { lineNumber: number; lineElement: HTMLElement; lineText: string } | null = null;
  let deepestCodeElement: HTMLElement | null = null;

  for (const node of elements) {
    const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
    if (!el) continue;
    // Skip GitHub's overlay textarea and our own tooltip when searching for the rendered line element
    if (
      el.tagName === 'TEXTAREA' ||
      el.id === 'read-only-cursor-text-area' ||
      el.id === 'code-hop-tooltip'
    ) {
      continue;
    }
    const found = adapter.findLineNumberFromTarget(el, doc);
    if (found) {
      lineInfo = found;
      deepestCodeElement = el;
      break;
    }
  }

  // Fallback for Firefox/Chrome when GitHub marks code lines as `inert` (`pointer-events: none`)
  // underneath `textarea#read-only-cursor-text-area` so `elementsFromPoint` skips them.
  if (!lineInfo) {
    lineInfo = findCodeLineAtPoint(doc, adapter, event.clientX, event.clientY);
    if (lineInfo) {
      deepestCodeElement = findDeepestTokenElementAtPoint(
        lineInfo.lineElement,
        event.clientX,
        event.clientY,
      );
    }
  } else if (deepestCodeElement === lineInfo.lineElement) {
    deepestCodeElement = findDeepestTokenElementAtPoint(
      lineInfo.lineElement,
      event.clientX,
      event.clientY,
    );
  }

  if (!lineInfo || !deepestCodeElement) {
    return null;
  }

  // If deepestCodeElement is a chunked [data-code-text] span, prefer its parent syntax span
  if (
    deepestCodeElement.hasAttribute?.('data-code-text') &&
    deepestCodeElement.parentElement &&
    deepestCodeElement.parentElement !== lineInfo.lineElement &&
    lineInfo.lineElement.contains(deepestCodeElement.parentElement)
  ) {
    deepestCodeElement = deepestCodeElement.parentElement;
  }

  const { lineNumber, lineElement } = lineInfo;
  const fullFileLine =
    fullFileLines && lineNumber >= 1 && lineNumber <= fullFileLines.length
      ? fullFileLines[lineNumber - 1]
      : undefined;
  const lineText =
    fullFileLine !== undefined
      ? fullFileLine.includes('\t') && lineInfo.lineText.length > fullFileLine.length
        ? lineInfo.lineText
        : fullFileLine
      : lineInfo.lineText;

  if (!lineText) {
    return null;
  }

  const segments = collectLineTextSegments(lineElement);

  // 1. Try geometric Range bounding boxes (works even when lineElement is `inert`)
  let column: number | null = resolveColumnByRangeGeometry(doc, segments, event.clientX);

  // 2. Try standard Firefox caretPositionFromPoint / WebKit caretRangeFromPoint
  if (column === null) {
    const overlayTextarea = doc.querySelector<HTMLElement>('textarea#read-only-cursor-text-area');
    const prevPointerEvents = overlayTextarea?.style.pointerEvents;
    if (overlayTextarea) {
      overlayTextarea.style.pointerEvents = 'none';
    }

    try {
      const anyDoc = doc as Document & {
        caretPositionFromPoint?: (
          x: number,
          y: number,
        ) => { offsetNode: Node; offset: number } | null;
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
      };

      if (typeof anyDoc.caretPositionFromPoint === 'function') {
        const pos = anyDoc.caretPositionFromPoint(event.clientX, event.clientY);
        if (pos?.offsetNode && lineElement.contains(pos.offsetNode) && pos.offsetNode !== lineElement) {
          column = getTextOffsetInElement(lineElement, pos.offsetNode, pos.offset);
        }
      } else if (typeof anyDoc.caretRangeFromPoint === 'function') {
        const range = anyDoc.caretRangeFromPoint(event.clientX, event.clientY);
        if (
          range?.startContainer &&
          lineElement.contains(range.startContainer) &&
          range.startContainer !== lineElement
        ) {
          column = getTextOffsetInElement(lineElement, range.startContainer, range.startOffset);
        }
      }
    } finally {
      if (overlayTextarea) {
        overlayTextarea.style.pointerEvents = prevPointerEvents ?? '';
      }
    }
  }

  // 3. Fallback: calculate offset from deepestCodeElement's text position and bounding box
  if (column === null) {
    const baseOffset = getTextOffsetInElement(lineElement, deepestCodeElement, 0) ?? 0;
    const elText = (deepestCodeElement.textContent ?? '').replace(/\r?\n/g, '');
    const rect = deepestCodeElement.getBoundingClientRect();
    if (rect.width > 0 && elText.length > 0 && event.clientX >= rect.left) {
      const ratio = Math.max(0, Math.min(0.999, (event.clientX - rect.left) / rect.width));
      const relativeChar = Math.floor(ratio * elText.length);
      column = baseOffset + relativeChar;
    } else {
      column = baseOffset;
    }
  }

  column = Math.max(0, Math.min(lineText.length - 1, column));

  return {
    lineNumber,
    column,
    lineText,
    lineElement,
    tokenElement: deepestCodeElement,
  };
}

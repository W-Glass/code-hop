// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexManager } from '../src/core/indexManager';
import { SourceLocation } from '../src/core/types';
import { javaAnalyzer } from '../src/languages/java/javaAnalyzer';
import { githubAdapter } from '../src/platforms/github/githubAdapter';
import { NavigationController } from '../src/ui/navigationController';

describe('NavigationController (GitHub DOM integration)', () => {
  const controllerJavaSource = [
    'package com.acme.web;',
    'import com.acme.service.PaymentService;',
    'public class CheckoutController {',
    '  private final PaymentService paymentService;',
    '  public void checkout() {',
    '    paymentService.charge();',
    '  }',
    '}',
  ].join('\n');

  const paymentServiceJavaSource = [
    'package com.acme.service;',
    'public class PaymentService {',
    '  public void charge() {',
    '  }',
    '}',
  ].join('\n');

  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    Object.defineProperty(window, 'location', {
      value: new URL(
        'https://github.com/acme/payments/blob/main/src/main/java/com/acme/web/CheckoutController.java',
      ),
      writable: true,
      configurable: true,
    });
  });

  function buildGitHubDom() {
    const textarea = document.createElement('textarea');
    textarea.id = 'read-only-cursor-text-area';
    textarea.value = controllerJavaSource;
    document.body.appendChild(textarea);

    const container = document.createElement('div');
    container.className = 'react-code-lines';

    // Line 2: import com.acme.service.PaymentService;
    const line2 = document.createElement('div');
    line2.id = 'LC2';
    line2.className = 'react-code-line-contents';
    line2.innerHTML =
      '<span class="pl-k">import</span> <span class="pl-smi" id="imp-pkg">com.acme.service.</span><span class="pl-smi" id="imp-type">PaymentService</span>;';
    container.appendChild(line2);

    // Line 6: paymentService.charge();
    const line6 = document.createElement('div');
    line6.id = 'LC6';
    line6.className = 'react-code-line-contents';
    line6.innerHTML =
      '    <span class="pl-smi" id="recv-var">paymentService</span>.<span class="pl-en" id="call-charge">charge</span>();';
    container.appendChild(line6);

    document.body.appendChild(container);
  }

  it('highlights token on Ctrl+Hover and navigates in the same tab on Ctrl+Click', async () => {
    buildGitHubDom();

    // Override location.href for githubAdapter URL parsing in JSDOM
    Object.defineProperty(window, 'location', {
      value: new URL(
        'https://github.com/acme/payments/blob/main/src/main/java/com/acme/web/CheckoutController.java',
      ),
      writable: true,
    });

    const fetcher = vi.fn(async (loc: SourceLocation) => {
      if (loc.filePath === 'src/main/java/com/acme/service/PaymentService.java') {
        return paymentServiceJavaSource;
      }
      return null;
    });

    const navigatedUrls: string[] = [];
    const indexManager = new IndexManager([javaAnalyzer], [githubAdapter], fetcher);
    const controller = new NavigationController(
      indexManager,
      document,
      window,
      (url) => navigatedUrls.push(url),
    );
    controller.start();

    const chargeSpan = document.getElementById('call-charge')!;

    // Trigger Ctrl+Hover on `charge`
    const moveEvent = new MouseEvent('mousemove', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      clientX: 100,
      clientY: 120,
    });
    Object.defineProperty(moveEvent, 'target', { value: chargeSpan });
    await controller.handleMouseMove(moveEvent);

    expect(chargeSpan.classList.contains('code-hop-active-token')).toBe(true);
    const tooltip = document.getElementById('code-hop-tooltip');
    expect(tooltip?.style.display).toBe('block');
    expect(tooltip?.textContent).toContain('PaymentService.java:3');

    // Trigger Ctrl+Click on `charge`
    const clickEvent = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      button: 0,
      clientX: 100,
      clientY: 120,
    });
    Object.defineProperty(clickEvent, 'target', { value: chargeSpan });
    const handled = await controller.handleClick(clickEvent);

    expect(handled).toBe(true);
    expect(navigatedUrls).toEqual([
      'https://github.com/acme/payments/blob/main/src/main/java/com/acme/web/CheckoutController.java'.replace(
        'src/main/java/com/acme/web/CheckoutController.java',
        'src/main/java/com/acme/service/PaymentService.java#L3',
      ),
    ]);

    controller.stop();
  });

  it('resolves same-file methods when GitHub code lines are inert under textarea overlay and blank lines contain literal newlines', async () => {
    const abstractFilterableLines = [
      'package org.apache.logging.log4j.core.filter;',
      '',
      'public abstract class AbstractFilterable {',
      '  public abstract static class Builder<B extends Builder<B>> {',
      '    public B asBuilder() {',
      '      return (B) this;',
      '    }',
      '',
      '    public B setFilter() {',
      '      return asBuilder();',
      '    }',
      '  }',
      '',
      '  public boolean stop(final long timeout, final String unit) {',
      '    return stop(timeout, unit, true);',
      '  }',
      '',
      '  protected boolean stop(final long timeout, final String unit, final boolean changeState) {',
      '    return true;',
      '  }',
      '}',
    ];

    Object.defineProperty(window, 'location', {
      value: new URL(
        'https://github.com/apache/logging-log4j2/blob/2.x/log4j-core/src/main/java/org/apache/logging/log4j/core/filter/AbstractFilterable.java',
      ),
      writable: true,
      configurable: true,
    });

    // Simulate modern GitHub embedded data with codeViewBlobLayoutRoute.StyledBlob
    // AND fallback DOM with literal '\n' in empty .react-file-line divs
    const container = document.createElement('div');
    container.className = 'react-code-lines';

    const overlayTextarea = document.createElement('textarea');
    overlayTextarea.id = 'read-only-cursor-text-area';
    overlayTextarea.value = '';
    container.appendChild(overlayTextarea);

    const inertWrapper = document.createElement('div');
    inertWrapper.setAttribute('inert', '');

    abstractFilterableLines.forEach((lineText, idx) => {
      const lineNum = idx + 1;
      const lineDiv = document.createElement('div');
      lineDiv.id = `LC${lineNum}`;
      lineDiv.className =
        'react-code-text react-code-line-contents-no-virtualization react-file-line html-div';
      if (lineText === '') {
        lineDiv.textContent = '\n';
      } else if (lineNum === 10) {
        lineDiv.innerHTML =
          '      <span class="pl-k">return</span> <span class="pl-en" id="call-as-builder">asBuilder</span>();';
      } else if (lineNum === 15) {
        lineDiv.innerHTML =
          '    <span class="pl-k">return</span> <span class="pl-en" id="call-stop-3">stop</span>(<span class="pl-s1">timeout</span>, <span class="pl-s1">unit</span>, <span class="pl-c1">true</span>);';
      } else {
        lineDiv.textContent = lineText;
      }

      // Mock bounding boxes for geometric hit-testing when elementsFromPoint skips [inert]
      lineDiv.getBoundingClientRect = () =>
        ({
          top: lineNum * 20,
          bottom: (lineNum + 1) * 20,
          left: 80,
          right: 800,
          width: 720,
          height: 20,
          x: 80,
          y: lineNum * 20,
          toJSON: () => {},
        }) as DOMRect;

      inertWrapper.appendChild(lineDiv);
    });

    container.appendChild(inertWrapper);
    document.body.appendChild(container);

    const asBuilderSpan = document.getElementById('call-as-builder')!;
    asBuilderSpan.getBoundingClientRect = () =>
      ({
        top: 10 * 20,
        bottom: 11 * 20,
        left: 160,
        right: 230,
        width: 70,
        height: 20,
        x: 160,
        y: 10 * 20,
        toJSON: () => {},
      }) as DOMRect;

    const stop3Span = document.getElementById('call-stop-3')!;
    stop3Span.getBoundingClientRect = () =>
      ({
        top: 15 * 20,
        bottom: 16 * 20,
        left: 140,
        right: 175,
        width: 35,
        height: 20,
        x: 140,
        y: 15 * 20,
        toJSON: () => {},
      }) as DOMRect;

    // Simulate Firefox >= 124 where elementsFromPoint only returns the overlay textarea and outer container
    document.elementsFromPoint = () => [overlayTextarea, container, document.body];

    const navigatedTargets: Array<{ url: string; line?: number; isSameFile: boolean }> = [];
    const indexManager = new IndexManager([javaAnalyzer], [githubAdapter], async () => null);
    const controller = new NavigationController(
      indexManager,
      document,
      window,
      (url, target) =>
        navigatedTargets.push({
          url,
          line: target.location.line,
          isSameFile: target.isSameFile,
        }),
    );
    controller.start();

    // 1. Ctrl+Click on `asBuilder()` at line 10 (target is overlayTextarea, resolved geometrically)
    const clickAsBuilder = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      button: 0,
      clientX: 180,
      clientY: 210,
    });
    Object.defineProperty(clickAsBuilder, 'target', { value: overlayTextarea });
    const handled1 = await controller.handleClick(clickAsBuilder);

    expect(handled1).toBe(true);
    expect(clickAsBuilder.defaultPrevented).toBe(true);
    expect(navigatedTargets[0]).toEqual({
      url: 'https://github.com/apache/logging-log4j2/blob/2.x/log4j-core/src/main/java/org/apache/logging/log4j/core/filter/AbstractFilterable.java#L5',
      line: 5,
      isSameFile: true,
    });

    // 2. Ctrl+Click on 3-arg `stop(timeout, unit, true)` at line 15 -> jumps to 3-param overload at line 18 (not line 14!)
    const clickStop = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      button: 0,
      clientX: 150,
      clientY: 310,
    });
    Object.defineProperty(clickStop, 'target', { value: overlayTextarea });
    const handled2 = await controller.handleClick(clickStop);

    expect(handled2).toBe(true);
    expect(navigatedTargets[1]).toEqual({
      url: 'https://github.com/apache/logging-log4j2/blob/2.x/log4j-core/src/main/java/org/apache/logging/log4j/core/filter/AbstractFilterable.java#L18',
      line: 18,
      isSameFile: true,
    });

    controller.stop();
  });

  it('does not highlight or navigate when Ctrl+Hovering or Ctrl+Clicking an external import not in the repo', async () => {
    const sourceWithExternal = [
      'package com.acme.web;',
      'import org.slf4j.Logger;',
      'public class CheckoutController {}',
    ].join('\n');

    const textarea = document.createElement('textarea');
    textarea.id = 'read-only-cursor-text-area';
    textarea.value = sourceWithExternal;
    document.body.appendChild(textarea);

    const container = document.createElement('div');
    container.className = 'react-code-lines';

    const line2 = document.createElement('div');
    line2.id = 'LC2';
    line2.className = 'react-code-line-contents';
    line2.innerHTML =
      '<span class="pl-k">import</span> <span class="pl-smi">org.slf4j.</span><span class="pl-smi" id="ext-logger">Logger</span>;';
    container.appendChild(line2);
    document.body.appendChild(container);

    const fetcher = vi.fn(async () => null);
    const navigatedUrls: string[] = [];
    const indexManager = new IndexManager([javaAnalyzer], [githubAdapter], fetcher);
    const controller = new NavigationController(
      indexManager,
      document,
      window,
      (url) => navigatedUrls.push(url),
    );
    controller.start();

    const loggerSpan = document.getElementById('ext-logger')!;

    const moveEvent = new MouseEvent('mousemove', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      clientX: 100,
      clientY: 120,
    });
    Object.defineProperty(moveEvent, 'target', { value: loggerSpan });
    await controller.handleMouseMove(moveEvent);

    expect(loggerSpan.classList.contains('code-hop-active-token')).toBe(false);
    expect(document.getElementById('code-hop-tooltip')?.style.display).not.toBe('block');

    const clickEvent = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      button: 0,
      clientX: 100,
      clientY: 120,
    });
    Object.defineProperty(clickEvent, 'target', { value: loggerSpan });
    const handled = await controller.handleClick(clickEvent);

    expect(handled).toBe(false);
    expect(navigatedUrls).toEqual([]);

    controller.stop();
  });
});

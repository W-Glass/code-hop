// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IndexManager } from '../src/core/indexManager';
import { SourceLocation } from '../src/core/types';
import { javaAnalyzer } from '../src/languages/java/javaAnalyzer';
import { bitbucketAdapter } from '../src/platforms/bitbucket/bitbucketAdapter';
import { NavigationController } from '../src/ui/navigationController';

describe('BitbucketAdapter', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  it('matches Bitbucket Cloud /src/ file URLs and rejects other URLs', () => {
    expect(
      bitbucketAdapter.matchesUrl(
        'https://bitbucket.org/b_c/jose4j/src/master/src/main/java/org/jose4j/jws/BaseSignatureAlgorithm.java',
      ),
    ).toBe(true);
    expect(
      bitbucketAdapter.matchesUrl(
        'https://www.bitbucket.org/b_c/jose4j/src/master/src/main/java/org/jose4j/jws/BaseSignatureAlgorithm.java#lines-42',
      ),
    ).toBe(true);
    expect(bitbucketAdapter.matchesUrl('https://bitbucket.org/b_c/jose4j/commits/')).toBe(false);
    expect(bitbucketAdapter.matchesUrl('https://bitbucket.org/b_c/jose4j/src/master/')).toBe(false);
    expect(
      bitbucketAdapter.matchesUrl('https://github.com/acme/repo/blob/main/src/Main.java'),
    ).toBe(false);
  });

  it('parses Bitbucket URLs including #lines-N, #lines-N:M, and ?at= branches with slashes', () => {
    const loc1 = bitbucketAdapter.parseCodePageUrl(
      'https://bitbucket.org/b_c/jose4j/src/master/src/main/java/org/jose4j/jws/BaseSignatureAlgorithm.java#lines-42',
    );
    expect(loc1).toEqual({
      host: 'bitbucket',
      owner: 'b_c',
      repo: 'jose4j',
      ref: 'master',
      filePath: 'src/main/java/org/jose4j/jws/BaseSignatureAlgorithm.java',
      line: 42,
    });

    const locRange = bitbucketAdapter.parseCodePageUrl(
      'https://bitbucket.org/b_c/jose4j/src/c01ded30/src/main/java/org/jose4j/jws/BaseSignatureAlgorithm.java?at=feature%2Fauth#lines-15:25',
    );
    expect(locRange).toEqual({
      host: 'bitbucket',
      owner: 'b_c',
      repo: 'jose4j',
      ref: 'c01ded30',
      filePath: 'src/main/java/org/jose4j/jws/BaseSignatureAlgorithm.java',
      line: 15,
    });

    const locSlashBranch = bitbucketAdapter.parseCodePageUrl(
      'https://bitbucket.org/acme/demo/src/feature/payments/src/main/java/com/acme/App.java?at=feature%2Fpayments',
    );
    expect(locSlashBranch).toEqual({
      host: 'bitbucket',
      owner: 'acme',
      repo: 'demo',
      ref: 'feature/payments',
      filePath: 'src/main/java/com/acme/App.java',
      line: undefined,
    });
  });

  it('builds Bitbucket raw and blob URLs with #lines-N anchors', () => {
    const loc: SourceLocation = {
      host: 'bitbucket',
      owner: 'b_c',
      repo: 'jose4j',
      ref: 'master',
      filePath: 'src/main/java/org/jose4j/jws/AlgorithmIdentifiers.java',
      line: 27,
    };

    expect(bitbucketAdapter.buildRawFileUrl(loc)).toBe(
      'https://bitbucket.org/b_c/jose4j/raw/master/src/main/java/org/jose4j/jws/AlgorithmIdentifiers.java',
    );
    expect(bitbucketAdapter.buildBlobUrl(loc)).toBe(
      'https://bitbucket.org/b_c/jose4j/src/master/src/main/java/org/jose4j/jws/AlgorithmIdentifiers.java#lines-27',
    );
    expect(bitbucketAdapter.buildBlobUrl({ ...loc, line: undefined })).toBe(
      'https://bitbucket.org/b_c/jose4j/src/master/src/main/java/org/jose4j/jws/AlgorithmIdentifiers.java',
    );
  });

  it('maps Monaco .view-line elements to line numbers via .margin-view-overlays top offsets', () => {
    document.body.innerHTML = `
      <div class="monaco-editor">
        <div class="margin-view-overlays">
          <div style="top:0px;height:18px;"><div class="line-numbers"><a class="line-number" data-line-num="1" href="#lines-1">1</a></div></div>
          <div style="top:18px;height:18px;"><div class="line-numbers"><a class="line-number" data-line-num="2" href="#lines-2">2</a></div></div>
          <div style="top:36px;height:18px;"><div class="line-numbers"><a class="line-number" data-line-num="3" href="#lines-3">3</a></div></div>
        </div>
        <div class="view-lines">
          <div style="top:0px;height:18px;" class="view-line"><span><span class="mtk1">package&nbsp;org.example;</span></span></div>
          <div style="top:18px;height:18px;" class="view-line"><span><span class="mtk1">import&nbsp;org.example.Helper;</span></span></div>
          <div style="top:36px;height:18px;" class="view-line"><span><span id="tok-cls" class="mtk1">&nbsp;&nbsp;Helper.run();</span></span></div>
        </div>
      </div>
    `;

    // Virtualized Monaco editor should return null so full raw content is fetched
    expect(bitbucketAdapter.extractCodeFromDocument(document)).toBeNull();

    const tok = document.getElementById('tok-cls')!;
    const hit = bitbucketAdapter.findLineNumberFromTarget(tok, document);
    expect(hit).not.toBeNull();
    expect(hit!.lineNumber).toBe(3);
    expect(hit!.lineText).toBe('  Helper.run();');

    const line2El = bitbucketAdapter.findCodeLineElement(document, 2);
    expect(line2El).not.toBeNull();
    expect(line2El!.textContent).toContain('Helper');
  });

  it('navigates cross-file and same-file Java symbols inside Bitbucket Monaco DOM', async () => {
    const controllerSource = [
      'package com.acme.web;',
      'import com.acme.service.PaymentService;',
      'public class CheckoutController {',
      '  private final PaymentService paymentService;',
      '  public void checkout() {',
      '    helper();',
      '    paymentService.charge();',
      '  }',
      '  private void helper() {',
      '  }',
      '}',
    ].join('\n');

    const paymentServiceSource = [
      'package com.acme.service;',
      'public class PaymentService {',
      '  public void charge() {',
      '  }',
      '}',
    ].join('\n');

    const pageUrl =
      'https://bitbucket.org/acme/payments/src/main/src/main/java/com/acme/web/CheckoutController.java';
    Object.defineProperty(window, 'location', {
      value: new URL(pageUrl),
      writable: true,
      configurable: true,
    });

    // Simulate Bitbucket's virtualized Monaco editor (only lines 6, 7, 9 mounted)
    document.body.innerHTML = `
      <div class="monaco-editor">
        <div class="margin-view-overlays">
          <div style="top:90px;height:18px;"><div class="line-numbers"><a class="line-number" data-line-num="6" href="#lines-6">6</a></div></div>
          <div style="top:108px;height:18px;"><div class="line-numbers"><a class="line-number" data-line-num="7" href="#lines-7">7</a></div></div>
          <div style="top:144px;height:18px;"><div class="line-numbers"><a class="line-number" data-line-num="9" href="#lines-9">9</a></div></div>
        </div>
        <div class="view-lines">
          <div style="top:90px;height:18px;" class="view-line"><span><span class="mtk1">&nbsp;&nbsp;&nbsp;&nbsp;</span><span id="call-helper" class="mtk6">helper</span><span class="mtk1">();</span></span></div>
          <div style="top:108px;height:18px;" class="view-line"><span><span class="mtk1">&nbsp;&nbsp;&nbsp;&nbsp;paymentService.</span><span id="call-charge" class="mtk6">charge</span><span class="mtk1">();</span></span></div>
          <div style="top:144px;height:18px;" class="view-line" id="line-9-view"><span><span class="mtk1">&nbsp;&nbsp;private&nbsp;void&nbsp;helper()&nbsp;{</span></span></div>
        </div>
      </div>
    `;

    const fetcher = vi.fn(async (loc: SourceLocation) => {
      if (loc.filePath === 'src/main/java/com/acme/web/CheckoutController.java') {
        return controllerSource;
      }
      if (loc.filePath === 'src/main/java/com/acme/service/PaymentService.java') {
        return paymentServiceSource;
      }
      return null;
    });

    const navigatedUrls: string[] = [];
    const indexManager = new IndexManager([javaAnalyzer], [bitbucketAdapter], fetcher);
    const controller = new NavigationController(
      indexManager,
      document,
      window,
      (url) => navigatedUrls.push(url),
    );
    controller.start();

    const chargeSpan = document.getElementById('call-charge')!;
    const hoverEvent = new MouseEvent('mousemove', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      clientX: 120,
      clientY: 115,
    });
    Object.defineProperty(hoverEvent, 'target', { value: chargeSpan });
    await controller.handleMouseMove(hoverEvent);

    expect(chargeSpan.classList.contains('code-hop-active-token')).toBe(true);
    expect(document.getElementById('code-hop-tooltip')?.textContent).toContain(
      'PaymentService.java:3',
    );

    const clickEvent = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      button: 0,
      clientX: 120,
      clientY: 115,
    });
    Object.defineProperty(clickEvent, 'target', { value: chargeSpan });
    const handled = await controller.handleClick(clickEvent);
    expect(handled).toBe(true);
    expect(navigatedUrls).toEqual([
      'https://bitbucket.org/acme/payments/src/main/src/main/java/com/acme/service/PaymentService.java#lines-3',
    ]);

    // Also verify default same-file navigation sets #lines-9 and flashes line 9
    const defaultController = new NavigationController(indexManager, document, window);
    defaultController.start();
    const helperSpan = document.getElementById('call-helper')!;
    const sameFileClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      button: 0,
      clientX: 90,
      clientY: 96,
    });
    Object.defineProperty(sameFileClick, 'target', { value: helperSpan });
    const sameFileHandled = await defaultController.handleClick(sameFileClick);
    expect(sameFileHandled).toBe(true);
    expect(window.location.hash).toBe('#lines-9');
    expect(document.getElementById('line-9-view')?.classList.contains('code-hop-target-line-flash')).toBe(
      true,
    );

    controller.stop();
    defaultController.stop();
  });

  it('scrolls Monaco scrollable container to off-screen virtualized lines using live line height', () => {
    document.body.innerHTML = `
      <div class="monaco-editor">
        <div class="monaco-scrollable-element" id="scroller">
          <div class="margin-view-overlays">
            <div style="top:0px;height:20px;"><a class="line-number" data-line-num="1" href="#lines-1">1</a></div>
            <div style="top:20px;height:20px;"><a class="line-number" data-line-num="2" href="#lines-2">2</a></div>
          </div>
          <div class="view-lines">
            <div style="top:0px;height:20px;" class="view-line">line 1</div>
            <div style="top:20px;height:20px;" class="view-line">line 2</div>
          </div>
        </div>
      </div>
    `;

    const scroller = document.getElementById('scroller')!;
    Object.defineProperty(scroller, 'scrollHeight', { value: 4000, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    const scrollToSpy = vi.fn();
    scroller.scrollTo = scrollToSpy;

    const scrolled = bitbucketAdapter.scrollToLine(document, window, 120);
    expect(scrolled).toBe(true);
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    // (120 - 1) * 20 - 400 / 2 = 2380 - 200 = 2180
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 2180, behavior: 'smooth' });
  });

  it('falls back to window.scrollTo when Monaco editor is auto-height', () => {
    document.body.innerHTML = `
      <div class="monaco-editor">
        <div class="margin-view-overlays">
          <div style="top:0px;height:18px;"><a class="line-number" data-line-num="1" href="#lines-1">1</a></div>
          <div style="top:18px;height:18px;"><a class="line-number" data-line-num="2" href="#lines-2">2</a></div>
        </div>
        <div class="view-lines">
          <div style="top:0px;height:18px;" class="view-line">line 1</div>
          <div style="top:18px;height:18px;" class="view-line">line 2</div>
        </div>
      </div>
    `;

    const winScrollSpy = vi.fn();
    Object.defineProperty(window, 'scrollTo', { value: winScrollSpy, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });

    const scrolled = bitbucketAdapter.scrollToLine(document, window, 100);
    expect(scrolled).toBe(true);
    expect(winScrollSpy).toHaveBeenCalledTimes(1);
    // (100 - 1) * 18 - 800 / 2 = 1782 - 400 = 1382
    expect(winScrollSpy).toHaveBeenCalledWith({ top: 1382, behavior: 'smooth' });
  });

  it('builds and parses Bitbucket workspace codesearch requests and responses', () => {
    const loc: SourceLocation = {
      host: 'bitbucket',
      owner: 'b_c',
      repo: 'jose4j',
      ref: 'master',
      filePath: 'src/main/java/org/jose4j/jws/BaseSignatureAlgorithm.java',
    };

    const req = bitbucketAdapter.buildCodeSearchRequest(
      loc,
      'extends BaseSignatureAlgorithm',
      '.java',
    );
    expect(req.method).toBe('POST');
    expect(req.url).toBe('https://bitbucket.org/!api/2.0/workspaces/b_c/codesearch');
    const parsedBody = JSON.parse(req.body ?? '{}');
    expect(parsedBody.query.search_term).toBe('extends BaseSignatureAlgorithm');
    expect(parsedBody.query.filters.and).toEqual([
      { attribute: 'repository', eq: 'jose4j' },
      { attribute: 'extension', eq: 'java' },
    ]);

    const okResult = bitbucketAdapter.parseCodeSearchResponse(
      200,
      JSON.stringify({
        matched_files: [
          {
            path: 'src/main/java/org/jose4j/jws/RsaUsingShaAlgorithm.java',
            matched_chunks: [
              {
                source_code: 'public class RsaUsingShaAlgorithm extends BaseSignatureAlgorithm {',
                line_range: { start: 25, end: 26 },
                matched_line_numbers: [25],
              },
            ],
          },
        ],
      }),
      loc,
    );
    expect(okResult.matches).toHaveLength(1);
    expect(okResult.matches[0].filePath).toBe(
      'src/main/java/org/jose4j/jws/RsaUsingShaAlgorithm.java',
    );
    expect(okResult.matches[0].chunks[0].lineStart).toBe(25);

    expect(bitbucketAdapter.parseCodeSearchResponse(401, '', loc).authRequired).toBe(true);
    expect(bitbucketAdapter.parseCodeSearchResponse(429, '', loc).rateLimited).toBe(true);
  });
});

// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { IndexManager } from '../src/core/indexManager';
import { CodeSearchExecutor, SourceLocation } from '../src/core/types';
import { javaAnalyzer } from '../src/languages/java/javaAnalyzer';
import { githubAdapter } from '../src/platforms/github/githubAdapter';
import { NavigationController } from '../src/ui/navigationController';

describe('Subtype search & SubtypeOverlay', () => {
  it('finds Java subclasses and interface implementations while ignoring permits and conflicting imports', () => {
    const subClassFile = javaAnalyzer.parseFile(
      [
        'package com.acme.filter;',
        'public class CompositeFilter extends AbstractFilterable implements Filter, Serializable {',
        '}',
      ].join('\n'),
      'src/main/java/com/acme/filter/CompositeFilter.java',
    );

    const byBase = javaAnalyzer.findSubtypesInParsedFile(
      subClassFile,
      'AbstractFilterable',
      'com.acme.filter',
    );
    expect(byBase).toHaveLength(1);
    expect(byBase[0].symbol.name).toBe('CompositeFilter');
    expect(byBase[0].relation).toBe('extends');

    const byIface = javaAnalyzer.findSubtypesInParsedFile(
      subClassFile,
      'Filter',
      'com.acme.filter',
    );
    expect(byIface).toHaveLength(1);
    expect(byIface[0].symbol.name).toBe('CompositeFilter');
    expect(byIface[0].relation).toBe('implements');

    // Conflicting import of a different Filter class from another package should be ignored
    const conflictingFile = javaAnalyzer.parseFile(
      [
        'package com.other.web;',
        'import jakarta.servlet.Filter;',
        'public class ServletFilter implements Filter {',
        '}',
      ].join('\n'),
      'src/main/java/com/other/web/ServletFilter.java',
    );
    expect(
      javaAnalyzer.findSubtypesInParsedFile(conflictingFile, 'Filter', 'com.acme.filter'),
    ).toHaveLength(0);

    // Sealed class `permits` should NOT treat permitted subclasses as supertypes
    const sealedFile = javaAnalyzer.parseFile(
      'package com.acme.shape;\npublic sealed class Shape permits Circle, Square {}\n',
      'src/main/java/com/acme/shape/Shape.java',
    );
    expect(sealedFile.symbols[0].superTypes).toBeUndefined();
  });

  it('builds and parses GitHub Blackbird code search requests and responses', () => {
    const loc: SourceLocation = {
      host: 'github',
      owner: 'apache',
      repo: 'logging-log4j2',
      ref: '2.x',
      filePath: 'log4j-core/src/main/java/org/apache/logging/log4j/core/filter/AbstractFilterable.java',
    };

    const req = githubAdapter.buildCodeSearchRequest(loc, 'extends AbstractFilterable', '.java');
    expect(req.method).toBe('GET');
    expect(req.url).toContain('https://github.com/search?q=');
    expect(req.headers?.Accept).toBe('application/json');

    const okResult = githubAdapter.parseCodeSearchResponse(
      200,
      JSON.stringify({
        payload: {
          blackbirdSearchRoute: {
            logged_in: true,
            results: [
              {
                path: 'log4j-core/src/main/java/org/apache/logging/log4j/core/appender/AbstractAppender.java',
                snippets: [
                  {
                    starting_line_number: 42,
                    lines: ['public abstract class AbstractAppender <mark>extends AbstractFilterable</mark> {'],
                  },
                ],
              },
            ],
          },
        },
      }),
      loc,
    );
    expect(okResult.authRequired).toBeUndefined();
    expect(okResult.matches).toHaveLength(1);
    expect(okResult.matches[0].filePath).toBe(
      'log4j-core/src/main/java/org/apache/logging/log4j/core/appender/AbstractAppender.java',
    );

    const loggedOut = githubAdapter.parseCodeSearchResponse(
      200,
      JSON.stringify({
        payload: {
          blackbirdSearchRoute: {
            logged_in: false,
            results: [],
          },
        },
      }),
      loc,
    );
    expect(loggedOut.authRequired).toBe(true);
  });

  it('resolves same-file and cross-file subclasses via IndexManager.findSubtypes and caches results', async () => {
    const baseSource = [
      'package com.acme.core;',
      'public abstract class BaseHandler {',
      '  public static class DefaultHandler extends BaseHandler {}',
      '}',
    ].join('\n');

    const httpHandlerSource = [
      'package com.acme.web;',
      'import com.acme.core.BaseHandler;',
      'public class HttpHandler extends BaseHandler {',
      '}',
    ].join('\n');

    const commentOnlySource = [
      'package com.acme.docs;',
      '// Example: class Fake extends BaseHandler {}',
      'public class DocsHelper {}',
    ].join('\n');

    const files: Record<string, string> = {
      'src/main/java/com/acme/core/BaseHandler.java': baseSource,
      'src/main/java/com/acme/web/HttpHandler.java': httpHandlerSource,
      'src/main/java/com/acme/docs/DocsHelper.java': commentOnlySource,
    };

    const codeSearcher = vi.fn<Parameters<CodeSearchExecutor>, ReturnType<CodeSearchExecutor>>(
      async () => ({
        ok: true,
        status: 200,
        body: JSON.stringify({
          payload: {
            blackbirdSearchRoute: {
              logged_in: true,
              results: [
                { path: 'src/main/java/com/acme/web/HttpHandler.java', snippets: [] },
                { path: 'src/main/java/com/acme/docs/DocsHelper.java', snippets: [] },
              ],
            },
          },
        }),
      }),
    );

    const indexManager = new IndexManager(
      [javaAnalyzer],
      [githubAdapter],
      async (loc) => files[loc.filePath] ?? null,
      { codeSearcher },
    );

    const loc: SourceLocation = {
      host: 'github',
      owner: 'acme',
      repo: 'demo',
      ref: 'main',
      filePath: 'src/main/java/com/acme/core/BaseHandler.java',
    };
    const parsed = await indexManager.indexCurrentFile(loc, baseSource);
    const baseSym = parsed!.symbols.find((s) => s.name === 'BaseHandler')!;

    const result = await indexManager.findSubtypes(baseSym);
    expect(result.subtypes.map((s) => s.name)).toEqual(['DefaultHandler', 'HttpHandler']);
    expect(result.subtypes[1].url).toBe(
      'https://github.com/acme/demo/blob/main/src/main/java/com/acme/web/HttpHandler.java#L3',
    );
    expect(codeSearcher).toHaveBeenCalledTimes(1);

    // Second call should hit cache without calling codeSearcher again
    const cachedResult = await indexManager.findSubtypes(baseSym);
    expect(cachedResult.subtypes).toHaveLength(2);
    expect(codeSearcher).toHaveBeenCalledTimes(1);
  });

  it('renders inline Subclasses trigger button and opens navigable popover on click', async () => {
    const baseSource = [
      'package com.acme.core;',
      'public interface Plugin {',
      '  void run();',
      '}',
    ].join('\n');

    const implSource = [
      'package com.acme.ext;',
      'import com.acme.core.Plugin;',
      'public class AuditPlugin implements Plugin {',
      '  public void run() {}',
      '}',
    ].join('\n');

    const pageUrl = 'https://github.com/acme/demo/blob/main/src/main/java/com/acme/core/Plugin.java';
    Object.defineProperty(window, 'location', {
      value: new URL(pageUrl),
      writable: true,
      configurable: true,
    });

    document.body.innerHTML = `
      <div class="react-code-lines">
        <div id="LC1" class="react-file-line">package com.acme.core;</div>
        <div id="LC2" class="react-file-line">public interface Plugin {</div>
        <div id="LC3" class="react-file-line">  void run();</div>
        <div id="LC4" class="react-file-line">}</div>
      </div>
    `;

    const codeSearcher: CodeSearchExecutor = vi.fn(async () => ({
      ok: true,
      status: 200,
      body: JSON.stringify({
        payload: {
          blackbirdSearchRoute: {
            logged_in: true,
            results: [
              { path: 'src/main/java/com/acme/ext/AuditPlugin.java', snippets: [] },
            ],
          },
        },
      }),
    }));

    const indexManager = new IndexManager(
      [javaAnalyzer],
      [githubAdapter],
      async (loc) =>
        loc.filePath === 'src/main/java/com/acme/ext/AuditPlugin.java' ? implSource : baseSource,
      { codeSearcher },
    );

    const navigatedUrls: string[] = [];
    const controller = new NavigationController(
      indexManager,
      document,
      window,
      (url) => navigatedUrls.push(url),
    );
    controller.start();
    await controller.refreshPageIndex();

    const triggerBtn = document.querySelector<HTMLButtonElement>('.code-hop-subtype-trigger');
    expect(triggerBtn).not.toBeNull();
    expect(triggerBtn?.textContent).toContain('Implementations');

    triggerBtn!.click();
    await new Promise((r) => setTimeout(r, 20));

    const popover = document.getElementById('code-hop-subtype-popover');
    expect(popover?.style.display).toBe('block');
    const item = popover?.querySelector<HTMLButtonElement>('.code-hop-popover-item');
    expect(item?.textContent).toContain('AuditPlugin');

    item!.click();
    expect(navigatedUrls).toEqual([
      'https://github.com/acme/demo/blob/main/src/main/java/com/acme/ext/AuditPlugin.java#L3',
    ]);
    expect(popover?.style.display).toBe('none');

    controller.stop();
  });
});

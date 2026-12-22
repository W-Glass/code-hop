import { IndexManager } from '../src/core/indexManager';
import {
  CodeHostAdapter,
  HostCodeSearchHttpResponse,
  HostCodeSearchRequest,
  SourceLocation,
} from '../src/core/types';
import { javaAnalyzer } from '../src/languages/java/javaAnalyzer';
import { javascriptAnalyzer, typescriptAnalyzer } from '../src/languages/jsts/jstsAnalyzer';
import { kotlinAnalyzer } from '../src/languages/kotlin/kotlinAnalyzer';
import { pythonAnalyzer } from '../src/languages/python/pythonAnalyzer';
import { bitbucketAdapter } from '../src/platforms/bitbucket/bitbucketAdapter';
import { githubAdapter } from '../src/platforms/github/githubAdapter';
import { NavigationController } from '../src/ui/navigationController';
import type {
  FetchRawFileMessage,
  FetchRawFileResponse,
  SearchCodeMessage,
  SearchCodeResponse,
} from './background';

const adapters: CodeHostAdapter[] = [githubAdapter, bitbucketAdapter];

async function fetchRawFile(location: SourceLocation): Promise<string | null> {
  const adapter = adapters.find((a) => a.id === location.host);
  if (!adapter) {
    return null;
  }

  const rawUrl = adapter.buildRawFileUrl(location);

  try {
    if (typeof browser !== 'undefined' && browser.runtime?.sendMessage) {
      const msg: FetchRawFileMessage = {
        type: 'CODE_HOP_FETCH_RAW_FILE',
        url: rawUrl,
      };
      const response = (await browser.runtime.sendMessage(msg)) as
        | FetchRawFileResponse
        | undefined;
      if (response) {
        return response.ok ? response.content : null;
      }
    }
  } catch {
    // Fall back to direct fetch if background message fails
  }

  try {
    const res = await fetch(rawUrl, { credentials: 'same-origin' });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

async function executeCodeSearch(
  request: HostCodeSearchRequest,
): Promise<HostCodeSearchHttpResponse> {
  try {
    if (typeof browser !== 'undefined' && browser.runtime?.sendMessage) {
      const msg: SearchCodeMessage = {
        type: 'CODE_HOP_SEARCH_CODE',
        url: request.url,
        method: request.method,
        headers: request.headers,
        body: request.body,
      };
      const response = (await browser.runtime.sendMessage(msg)) as
        | SearchCodeResponse
        | undefined;
      if (response) {
        return response;
      }
    }
  } catch {
    // Fall back to direct same-origin fetch
  }

  try {
    const res = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      credentials: 'include',
    });
    return {
      ok: res.ok,
      status: res.status,
      body: await res.text(),
    };
  } catch {
    return { ok: false, status: 0, body: '' };
  }
}

export default defineContentScript({
  matches: [
    '*://github.com/*',
    '*://www.github.com/*',
    '*://bitbucket.org/*',
    '*://www.bitbucket.org/*',
  ],
  runAt: 'document_idle',
  main(ctx) {
    const indexManager = new IndexManager(
      [javaAnalyzer, kotlinAnalyzer, typescriptAnalyzer, javascriptAnalyzer, pythonAnalyzer],
      adapters,
      fetchRawFile,
      { codeSearcher: executeCodeSearch },
    );

    const controller = new NavigationController(indexManager, document, window);
    controller.start();

    const handleNavigation = () => {
      // Allow GitHub's React view a short tick to update DOM on SPA transitions
      setTimeout(() => {
        void controller.refreshPageIndex();
      }, 150);
    };

    ctx.addEventListener(window, 'wxt:locationchange', handleNavigation);
    ctx.addEventListener(document, 'turbo:load', handleNavigation);
    ctx.addEventListener(window, 'popstate', handleNavigation);

    ctx.onInvalidated(() => {
      controller.stop();
    });
  },
});

import { IndexManager } from '../src/core/indexManager';
import { SourceLocation } from '../src/core/types';
import { javaAnalyzer } from '../src/languages/java/javaAnalyzer';
import { githubAdapter } from '../src/platforms/github/githubAdapter';
import { NavigationController } from '../src/ui/navigationController';
import type { FetchRawFileMessage, FetchRawFileResponse } from './background';

async function fetchRawFile(location: SourceLocation): Promise<string | null> {
  const rawUrl = githubAdapter.buildRawFileUrl(location);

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
    const res = await fetch(rawUrl);
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

export default defineContentScript({
  matches: ['*://github.com/*', '*://www.github.com/*'],
  runAt: 'document_idle',
  main(ctx) {
    const indexManager = new IndexManager(
      [javaAnalyzer],
      [githubAdapter],
      fetchRawFile,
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

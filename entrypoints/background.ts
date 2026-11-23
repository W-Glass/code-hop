export interface FetchRawFileMessage {
  type: 'CODE_HOP_FETCH_RAW_FILE';
  url: string;
}

export interface FetchRawFileResponse {
  ok: boolean;
  content: string | null;
}

const rawFileCache = new Map<string, string | null>();
const MAX_RAW_CACHE_SIZE = 200;

function setCachedRawFile(url: string, content: string | null): void {
  if (rawFileCache.has(url)) {
    rawFileCache.delete(url);
  } else if (rawFileCache.size >= MAX_RAW_CACHE_SIZE) {
    const oldest = rawFileCache.keys().next().value;
    if (oldest !== undefined) {
      rawFileCache.delete(oldest);
    }
  }
  rawFileCache.set(url, content);
}

export default defineBackground(() => {
  browser.runtime.onMessage.addListener(
    (message: unknown): Promise<FetchRawFileResponse> | undefined => {
      if (
        typeof message !== 'object' ||
        message === null ||
        (message as FetchRawFileMessage).type !== 'CODE_HOP_FETCH_RAW_FILE'
      ) {
        return undefined;
      }

      const { url } = message as FetchRawFileMessage;
      if (rawFileCache.has(url)) {
        const cached = rawFileCache.get(url) ?? null;
        return Promise.resolve({ ok: cached !== null, content: cached });
      }

      return fetch(url, { credentials: 'same-origin' })
        .then(async (res): Promise<FetchRawFileResponse> => {
          if (!res.ok) {
            setCachedRawFile(url, null);
            return { ok: false, content: null };
          }
          const text = await res.text();
          setCachedRawFile(url, text);
          return { ok: true, content: text };
        })
        .catch((): FetchRawFileResponse => {
          return { ok: false, content: null };
        });
    },
  );
});

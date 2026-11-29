export interface FetchRawFileMessage {
  type: 'CODE_HOP_FETCH_RAW_FILE';
  url: string;
}

export interface FetchRawFileResponse {
  ok: boolean;
  content: string | null;
}

export interface SearchCodeMessage {
  type: 'CODE_HOP_SEARCH_CODE';
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}

export interface SearchCodeResponse {
  ok: boolean;
  status: number;
  body: string;
}

const rawFileCache = new Map<string, string | null>();
const inFlightRequests = new Map<string, Promise<FetchRawFileResponse>>();
const MAX_RAW_CACHE_SIZE = 200;
const DEFAULT_BACKOFF_MS = 30_000;
let backoffUntil = 0;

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

function parseRetryAfterMs(headerValue: string | null): number {
  if (!headerValue) {
    return DEFAULT_BACKOFF_MS;
  }
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 120_000);
  }
  return DEFAULT_BACKOFF_MS;
}

export default defineBackground(() => {
  browser.runtime.onMessage.addListener(
    (message: unknown): Promise<FetchRawFileResponse | SearchCodeResponse> | undefined => {
      if (typeof message !== 'object' || message === null) {
        return undefined;
      }

      const msgType = (message as { type?: string }).type;

      if (msgType === 'CODE_HOP_SEARCH_CODE') {
        const { url, method, headers, body } = message as SearchCodeMessage;
        return fetch(url, {
          method,
          headers,
          body,
          credentials: 'include',
        })
          .then(async (res): Promise<SearchCodeResponse> => {
            const text = await res.text();
            return {
              ok: res.ok,
              status: res.status,
              body: text,
            };
          })
          .catch((): SearchCodeResponse => ({
            ok: false,
            status: 0,
            body: '',
          }));
      }

      if (msgType !== 'CODE_HOP_FETCH_RAW_FILE') {
        return undefined;
      }

      const { url } = message as FetchRawFileMessage;
      if (rawFileCache.has(url)) {
        const cached = rawFileCache.get(url) ?? null;
        return Promise.resolve({ ok: cached !== null, content: cached });
      }

      if (Date.now() < backoffUntil) {
        return Promise.resolve({ ok: false, content: null });
      }

      const existing = inFlightRequests.get(url);
      if (existing) {
        return existing;
      }

      let credentials: RequestCredentials = 'same-origin';
      try {
        const host = new URL(url).hostname;
        if (host === 'bitbucket.org' || host === 'www.bitbucket.org') {
          credentials = 'include';
        }
      } catch {
        // keep default credentials
      }

      const request = fetch(url, { credentials })
        .then(async (res): Promise<FetchRawFileResponse> => {
          if (res.status === 429 || res.status >= 500) {
            backoffUntil = Date.now() + parseRetryAfterMs(res.headers.get('retry-after'));
            return { ok: false, content: null };
          }
          if (!res.ok) {
            if (res.status === 404 || res.status === 403) {
              setCachedRawFile(url, null);
            }
            return { ok: false, content: null };
          }
          const text = await res.text();
          setCachedRawFile(url, text);
          return { ok: true, content: text };
        })
        .catch((): FetchRawFileResponse => {
          return { ok: false, content: null };
        })
        .finally(() => {
          inFlightRequests.delete(url);
        });

      inFlightRequests.set(url, request);
      return request;
    },
  );
});

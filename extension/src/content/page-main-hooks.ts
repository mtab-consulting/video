(() => {
  const FLAG = '__UVD_MAIN__';
  const host = window as unknown as Record<string, unknown>;
  if (host[FLAG]) return;
  host[FLAG] = true;

  const BODY_LIMIT = 512 * 1024;
  const JSON_READ_LIMIT = 96 * 1024;
  const urls = new WeakMap<XMLHttpRequest, string>();
  const queue: Array<Record<string, unknown>> = [];
  let stopped = false;
  let installed = false;
  let reads = 0;
  let bootAttempts = 0;

  const boot = (): void => {
    if (stopped) return;
    if (!installed) {
      install();
      installed = true;
    }
    flush();
    bootAttempts += 1;
    if (!document.documentElement?.getAttribute('data-uvd-nonce') && bootAttempts < 25) {
      window.setTimeout(boot, 200);
    }
  };

  const post = (payload: Record<string, unknown>): void => {
    const nonce = document.documentElement?.getAttribute('data-uvd-nonce');
    if (!nonce) {
      if (queue.length < 50) queue.push(payload);
      return;
    }
    try {
      window.postMessage({ source: 'uvd-main', nonce, ...payload }, window.location.origin);
    } catch {
      /* Страница должна продолжить работу, даже если мост недоступен. */
    }
  };

  const flush = (): void => {
    if (!document.documentElement?.getAttribute('data-uvd-nonce')) return;
    while (queue.length > 0) {
      const payload = queue.shift();
      if (payload) post(payload);
    }
  };

  const install = (): void => {
    const wrapHistory = (name: 'pushState' | 'replaceState'): void => {
      const original = history[name];
      history[name] = function (this: History, ...args: Parameters<History['pushState']>): unknown {
        const result = original.apply(this, args);
        post({ kind: 'spa', href: window.location.href, mode: name });
        return result;
      } as History['pushState'];
    };

    wrapHistory('pushState');
    wrapHistory('replaceState');
    window.addEventListener('popstate', () => post({ kind: 'spa', href: window.location.href, mode: 'popstate' }));
    window.addEventListener('hashchange', () => post({ kind: 'spa', href: window.location.href, mode: 'hashchange' }));
    wrapFetch();
    wrapXhr();
    wrapObjectUrl();
  };

  const wrapObjectUrl = (): void => {
    const original = URL.createObjectURL;
    URL.createObjectURL = function (object: Blob | MediaSource): string {
      const url = original.call(URL, object);
      const mse = typeof MediaSource !== 'undefined' && object instanceof MediaSource;
      const file = typeof Blob !== 'undefined' && object instanceof Blob;
      const mime = file ? object.type : '';
      const media = mse || mime === '' || /^(video|audio)\//i.test(mime) || mime === 'application/octet-stream';
      if (media) {
        post({
          kind: 'blob',
          url,
          mse,
          mime,
          size: file ? object.size : 0,
        });
      }
      return url;
    };
  };

  const requestUrlOf = (input: RequestInfo | URL): string => {
    try {
      if (typeof input === 'string' || input instanceof URL) return new URL(String(input), location.href).href;
      if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
    } catch {
      /* Нечитаемый адрес не должен ломать fetch страницы. */
    }
    return '';
  };

  const interesting = (url: string, mime: string): boolean =>
    /\.(m3u8|mpd|mp4|m4v|mov|webm|ogv|ogg|mp3|m4a|aac|ts|m4s|cmfv|cmfa)(?=[?#]|$)/i.test(url) ||
    /m3u8|mpegurl|\/hls\/|\/dash\/|type=hls|format=hls|type=dash|format=mpd/i.test(url) ||
    /mpegurl|dash\+xml|video\/|audio\/|mp2t|iso\.segment/i.test(mime);

  const shouldRead = (url: string, mime: string, lengthHeader: string | null): boolean => {
    const length = Number(lengthHeader);
    const playlist = /mpegurl|dash\+xml/i.test(mime)
      || /\.(m3u8|mpd)(?=[?#]|$)/i.test(url)
      || /m3u8|mpegurl|\/hls\/|\/dash\/|type=hls|format=hls|type=dash|format=mpd/i.test(url);
    if (playlist) return !Number.isFinite(length) || length <= BODY_LIMIT;
    const json = /json|text\/plain|\+xml|application\/xml|octet-stream/i.test(mime) || /\.json(?=[?#]|$)/i.test(url);
    if (!json) return false;
    return !Number.isFinite(length) || length <= JSON_READ_LIMIT;
  };

  const worthText = (url: string, mime: string, text: string): boolean =>
    interesting(url, mime) || text.includes('#EXTM3U') || text.includes('<MPD') || /"file"|"src"|"hls"|"manifest"/i.test(text);

  const readLimited = async (response: Response, limit: number): Promise<string | undefined> => {
    if (reads >= 2) return undefined;
    reads += 1;
    try {
      const reader = response.clone().body?.getReader();
      if (!reader) return undefined;
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (total < limit) {
        const step = await reader.read();
        if (step.done) break;
        chunks.push(step.value);
        total += step.value.byteLength;
      }
      await reader.cancel().catch(() => undefined);
      const bytes = new Uint8Array(Math.min(total, limit));
      let offset = 0;
      for (const chunk of chunks) {
        const slice = chunk.subarray(0, bytes.length - offset);
        bytes.set(slice, offset);
        offset += slice.length;
        if (offset >= bytes.length) break;
      }
      return new TextDecoder().decode(bytes);
    } catch {
      return undefined;
    } finally {
      reads -= 1;
    }
  };

  const reportNet = (via: 'fetch' | 'xhr', url: string, mime: string, status: number, text?: string): void => {
    if (!url) return;
    if (!text && !interesting(url, mime)) return;
    post({
      kind: 'net',
      via,
      url,
      mime,
      status,
      text: text && worthText(url, mime, text) ? text.slice(0, BODY_LIMIT) : undefined,
    });
  };

  const wrapFetch = (): void => {
    const original = window.fetch;
    if (typeof original !== 'function') return;
    window.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const requested = requestUrlOf(input);
      const promise = original.call(this, input, init);
      promise.then(
        (response) => {
          void (async () => {
            const mime = response.headers.get('content-type') || '';
            const finalUrl = response.url || requested;
            const limit = /mpegurl|dash\+xml/i.test(mime) || /\.(m3u8|mpd)(?=[?#]|$)/i.test(finalUrl) ? BODY_LIMIT : JSON_READ_LIMIT;
            const text = shouldRead(finalUrl, mime, response.headers.get('content-length')) ? await readLimited(response, limit) : undefined;
            reportNet('fetch', requested, mime, response.status, text);
            if (finalUrl && finalUrl !== requested) reportNet('fetch', finalUrl, mime, response.status);
          })().catch(() => undefined);
        },
        () => undefined,
      );
      return promise;
    };
  };

  const wrapXhr = (): void => {
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]): void {
      try {
        const raw = args[1];
        if (typeof raw === 'string' || raw instanceof URL) urls.set(this, new URL(String(raw), location.href).href);
      } catch {
        /* open страницы остаётся прежним. */
      }
      return originalOpen.apply(this, args as unknown as Parameters<XMLHttpRequest['open']>);
    } as XMLHttpRequest['open'];
    XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, ...args: unknown[]): void {
      this.addEventListener('load', () => {
        const url = urls.get(this);
        if (!url) return;
        let mime = '';
        try {
          mime = this.getResponseHeader('content-type') || '';
        } catch {
          mime = '';
        }
        let text = '';
        if (shouldRead(url, mime, safeLength(this))) {
          try {
            if (this.responseType === '' || this.responseType === 'text') text = (this.responseText || '').slice(0, JSON_READ_LIMIT);
            else if (this.responseType === 'json' && this.response && typeof this.response === 'object') text = JSON.stringify(this.response).slice(0, JSON_READ_LIMIT);
          } catch {
            text = '';
          }
        }
        const finalUrl = this.responseURL || url;
        reportNet('xhr', url, mime, this.status, text);
        if (finalUrl !== url) reportNet('xhr', finalUrl, mime, this.status);
      });
      return originalSend.apply(this, args as unknown as Parameters<XMLHttpRequest['send']>);
    } as XMLHttpRequest['send'];
  };

  const safeLength = (xhr: XMLHttpRequest): string | null => {
    try {
      return xhr.getResponseHeader('content-length');
    } catch {
      return null;
    }
  };

  boot();
})();

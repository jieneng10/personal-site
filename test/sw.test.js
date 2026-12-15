import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const entry = index.match(/src="(js\/main\.js[^"]*)"/)[1];
const production = 'https://site.example/personal-site/';

function createWorker(fetchImpl = vi.fn(), scope = production, userAgent = 'Chrome/130.0') {
  const handlers = {};
  const cache = {
    match: vi.fn().mockResolvedValue(undefined),
    put: vi.fn().mockResolvedValue(undefined),
    add: vi.fn().mockResolvedValue(undefined),
  };
  const caches = { open: vi.fn().mockResolvedValue(cache) };
  vm.runInNewContext(source, {
    self: {
      navigator: { userAgent },
      registration: { scope },
      addEventListener: (name, handler) => { handlers[name] = handler; },
      skipWaiting: vi.fn(),
    },
    caches, fetch: fetchImpl, Headers, Request, Response, URL, console, AbortController, AbortSignal, setTimeout, clearTimeout,
  });
  async function dispatch(path, options, destination = '') {
    const pending = [];
    let response;
    const request = new Request(new URL(path, scope), options);
    Object.defineProperty(request, 'destination', { value: destination });
    handlers.fetch({
      request,
      respondWith: promise => { response = promise; },
      waitUntil: promise => pending.push(promise),
    });
    await Promise.all(pending);
    return response;
  }
  return { dispatch, install: handlers.install, cache, caches };
}

describe('service worker', () => {
  it('retries only a stalled audio segment, never a cancelled request or a slow response body', async () => {
    vi.useFakeTimers();
    try {
      const get = vi.fn().mockImplementationOnce((_, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      })).mockResolvedValueOnce(new Response('retried', { status: 206 }));
      const { dispatch } = createWorker(get);
      const path = 'static/bgm/stream/snow.mp3';
      const headers = { range: 'bytes=262144-' };
      const pending = dispatch(path, { headers }, 'audio');
      await vi.advanceTimersByTimeAsync(9001);
      expect(await (await pending).text()).toBe('retried');
      expect(get).toHaveBeenCalledTimes(2);
      expect(get.mock.calls[1][0].headers.get('range')).toBe('bytes=262144-524287');
      expect(get.mock.calls[1][1].cache).toBe('reload');
      const controller = new AbortController();
      get.mockImplementationOnce((_, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      }));
      const cancelled = dispatch(path, { headers, signal: controller.signal }, 'audio');
      await vi.advanceTimersByTimeAsync(1);
      controller.abort();
      await vi.advanceTimersByTimeAsync(9001);
      expect((await cancelled).status).toBe(503);
      expect(get).toHaveBeenCalledTimes(3);
      get.mockResolvedValueOnce(new Response('data', { status: 206 }));
      const response = await dispatch(path, { headers }, 'audio');
      await vi.advanceTimersByTimeAsync(15000);
      expect(get.mock.calls[3][1].signal.aborted).toBe(false);
      expect(await response.text()).toBe('data');
      expect(get).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['static/bgm/desir.mp3', 512 * 1024],
    ['static/bgm/stream/desir.mp3', 256 * 1024],
    ['static/bgm/lite/desir.m4a', 256 * 1024],
  ])('buffers a longer range of %s without caching arbitrary seek offsets', async (file, size) => {
    const end = 131072 + size - 1;
    const get = vi.fn().mockResolvedValue(new Response('part', {
      status: 206, headers: { 'Content-Range': `bytes 131072-${end}/8680582` },
    }));
    const { dispatch, cache } = createWorker(get);
    const result = await dispatch(file, {
      headers: { range: 'bytes=131072-', 'if-range': '"song"' },
    }, 'audio');
    const sent = get.mock.calls[0][0];
    expect(sent.headers.get('range')).toBe(`bytes=131072-${end}`);
    expect(sent.headers.get('if-range')).toBe('"song"');
    expect(result.status).toBe(206);
    expect(result.headers.get('content-range')).toBe(`bytes 131072-${end}/8680582`);
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('replays a complete audio segment as 206 without storing it as the song', async () => {
    const get = vi.fn().mockImplementation(async () => new Response('tail', {
      status: 206, headers: {
        'Content-Range': 'bytes 262144-262147/262148', 'Content-Length': '4', 'ETag': '"one"',
      },
    }));
    const { dispatch, cache } = createWorker(get);
    const path = 'static/bgm/lite/desir.m4a';
    const options = { headers: { range: 'bytes=262144-' } };
    expect(await (await dispatch(path, options, 'audio')).text()).toBe('tail');
    const [key, item] = cache.put.mock.calls[0];
    expect(key).toBe(production + path + '?audio-part=262144-524287');
    expect(item.status).toBe(200);
    cache.match.mockImplementation(async k => k === key ? item.clone() : undefined);
    const replay = await dispatch(path, options, 'audio');
    expect(replay.status).toBe(206);
    expect(replay.headers.get('content-range')).toBe('bytes 262144-262147/262148');
    expect(await replay.text()).toBe('tail');
    expect(get).toHaveBeenCalledTimes(1);
    await dispatch(path, { headers: { range: 'bytes=262144-', 'if-range': '"new"' } }, 'audio');
    await dispatch(path, { ...options, cache: 'reload' }, 'audio');
    expect(get).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['bytes 0-3/4', '3', 'public'], ['bytes 0-4/5', '5', 'public'],
    ['bytes 0-3/999999', '4', 'public'], ['bytes 0-3/4', '4', 'private'],
    ['bytes 0-3/4', '4', 'no-store'], ['bytes 0-3/4', '4', 'no-cache'],
  ])('does not cache invalid or restricted audio (%s, %s, %s)', async (range, length, policy) => {
    const { dispatch, cache } = createWorker(async () => new Response('data', {
      status: 206, headers: {
        'Content-Range': range, 'Content-Length': length, 'Cache-Control': policy,
      },
    }));
    await dispatch('static/bgm/stream/snow.mp3', { headers: { range: 'bytes=0-' } }, 'audio');
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('uses a bounded next-track preview for playback without another download', async () => {
    const get = vi.fn().mockResolvedValue(new Response(new Uint8Array(262144), {
      status: 206, headers: { 'Content-Range': 'bytes 0-262143/3470000', 'Content-Length': '262144' },
    }));
    const path = 'static/bgm/stream/snow.mp3';
    const { dispatch, cache } = createWorker(get);
    await dispatch(path, { headers: { range: 'bytes=0-262143' } });
    const [key, item] = cache.put.mock.calls[0];
    expect(key).toBe(production + path + '?audio-part=0-262143');
    cache.match.mockImplementation(async k => k === key ? item.clone() : undefined);
    const result = await dispatch(path, { headers: { range: 'bytes=0-' } }, 'audio');
    expect(result.status).toBe(206);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('shares an in-flight preview with an immediate track change and recovers from a failed preview', async () => {
    const path = 'static/bgm/lite/snow.m4a';
    for (const fail of [false, true]) {
      const preview = Promise.withResolvers();
      const segment = () => new Response('test', {
        status: 206, headers: { 'Content-Range': 'bytes 0-3/4', 'Content-Length': '4' },
      });
      const get = vi.fn().mockReturnValueOnce(preview.promise).mockImplementation(async () => segment());
      const { dispatch, cache } = createWorker(get);
      const stored = new Map();
      cache.put.mockImplementation(async (key, value) => stored.set(key, value));
      cache.match.mockImplementation(async key => stored.get(key)?.clone());
      const loading = dispatch(path, { headers: { range: 'bytes=0-262143' } });
      const playing = dispatch(path, { headers: { range: 'bytes=0-' } }, 'audio');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(get).toHaveBeenCalledTimes(1);
      if (fail) preview.reject(new Error('network'));
      else preview.resolve(segment());
      await loading;
      expect(await (await playing).text()).toBe('test');
      expect(get).toHaveBeenCalledTimes(fail ? 2 : 1);
    }
  });

  it('serves a visited wallpaper without another download, but honors explicit reloads', async () => {
    const get = vi.fn().mockResolvedValue(new Response('new'));
    const { dispatch, cache } = createWorker(get);
    cache.match.mockResolvedValue(new Response('seen'));
    const path = 'static/wallpapers/2.webp';
    expect(await (await dispatch(path)).text()).toBe('seen');
    expect(get).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
    expect(await (await dispatch(path, { cache: 'reload' })).text()).toBe('new');
    expect(get).toHaveBeenCalledTimes(1);
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['audio', 'bytes=0-1023'], ['audio', 'bytes=-100'], ['audio', 'bytes=0-10,20-30'],
    ['audio', null], ['', 'bytes=0-'], ['audio', 'bytes=0-', 'Safari/605.1'],
  ])('preserves other range requests (%s, %s, %s)', async (destination, range, browser) => {
    const get = vi.fn().mockResolvedValue(new Response(null, { status: 206 }));
    const { dispatch } = createWorker(get, production, browser);
    await dispatch('static/bgm/snow.mp3', { headers: range ? { range } : {} }, destination);
    expect(get.mock.calls[0][0].headers.get('range')).toBe(range);
  });

  it.each(['https://site.example/', production])('pre-caches only the initial page under %s', async scope => {
    const { install, cache } = createWorker(vi.fn(), scope);
    let installation;
    install({ waitUntil: promise => { installation = promise; } });
    await installation;
    const assets = cache.add.mock.calls.map(([url]) => url);
    expect(assets).toContain(scope);
    expect(assets).toContain(scope + 'index.html');
    expect(assets).toContain(scope + 'js/home.js');
    expect(assets).toContain(scope + 'js/offline.js');
    expect(assets).toContain(scope + 'css/library.css');
    expect(assets).toContain(scope + entry);
    expect(index).toContain('rel="modulepreload" href="' + entry + '"');
    for (const [, module] of main.matchAll(/^import .*?['"]\.\/([^'"]+)['"]/gm)) {
      expect(assets).toContain(scope + 'js/' + module);
    }
    expect(assets).toContain(scope + 'static/images/default-avatar.webp');
    expect(assets.every(asset => asset.startsWith(scope))).toBe(true);
    expect(assets.join(' ')).not.toMatch(/\/bgm\/|\/wallpapers\/|\/(?:bundle\.min|cloud|comments|admin)\.js/);
  });

  it.each([
    ['https://cdn.example/script.js'], ['/other-site/'], ['data/admin-overrides.json'],
    ['reset-password.html?code=example'], ['index.html?code=example#articles'],
    ['#access_token=example'], ['index.html#access_token=example#news'], ['data/articles.json#articles'],
    ['index.html', { headers: { authorization: 'example' } }],
    ['index.html', { method: 'POST' }], ['index.html', { cache: 'no-store' }],
  ])('leaves requests outside the public allowlist to the browser: %s', async (path, options) => {
    const { dispatch, caches } = createWorker();
    expect(await dispatch(path, options)).toBeUndefined();
    expect(caches.open).not.toHaveBeenCalled();
  });

  it.each([
    ['data/articles.json', /^ps-core-/],
    ['static/bgm/desir.mp3', /^ps-media-/],
  ])('returns an offline response for uncached %s', async (path, cacheName) => {
    const { dispatch, caches } = createWorker(vi.fn().mockRejectedValue(new Error('offline')));
    expect((await dispatch(path)).status).toBe(503);
    expect(caches.open).toHaveBeenCalledWith(expect.stringMatching(cacheName));
  });

  it.each(['', '#articles', 'index.html#news', 'data/articles.json', 'data/anime-news.json'])('prefers a fresh %s and saves it', async path => {
    const { dispatch, cache } = createWorker(vi.fn().mockResolvedValue(new Response('current')));
    cache.match.mockResolvedValue(new Response('previous'));
    expect(await (await dispatch(path)).text()).toBe('current');
    expect(await cache.put.mock.calls[0][1].text()).toBe('current');
  });

  it.each(['#articles', 'index.html#news', '#article/1'])('opens the cached page offline at %s', async path => {
    const { dispatch, cache } = createWorker(vi.fn().mockRejectedValue(new Error('offline')));
    cache.match.mockResolvedValue(new Response('cached page'));
    expect(await (await dispatch(path)).text()).toBe('cached page');
  });

  it('uses offline news on initial load but signals a failed manual refresh', async () => {
    const { dispatch, cache } = createWorker(vi.fn().mockRejectedValue(new Error('offline')));
    cache.match.mockResolvedValue(new Response('previous'));
    expect(await (await dispatch('data/anime-news.json')).text()).toBe('previous');
    expect((await dispatch('data/anime-news.json', { cache: 'reload' })).status).toBe(503);
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('revalidates scripts in the background without overwriting them with private responses', async () => {
    const { dispatch, cache } = createWorker(vi.fn().mockResolvedValue(
      new Response('private content', { headers: { 'cache-control': 'private, no-store' } })
    ));
    cache.match.mockResolvedValue(new Response('cached script'));
    expect(await (await dispatch(entry)).text()).toBe('cached script');
    expect(cache.put).not.toHaveBeenCalled();
  });
});

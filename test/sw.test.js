import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const production = 'https://site.example/personal-site/';

function createWorker(fetchImpl = vi.fn(), scope = production) {
  const handlers = {};
  const cache = {
    match: vi.fn().mockResolvedValue(undefined),
    put: vi.fn().mockResolvedValue(undefined),
    add: vi.fn().mockResolvedValue(undefined),
  };
  const caches = { open: vi.fn().mockResolvedValue(cache) };
  vm.runInNewContext(source, {
    self: {
      registration: { scope },
      addEventListener: (name, handler) => { handlers[name] = handler; },
      skipWaiting: vi.fn(),
    },
    caches, fetch: fetchImpl, Response, URL, console,
  });
  async function dispatch(path, options) {
    const pending = [];
    let response;
    handlers.fetch({
      request: new Request(new URL(path, scope), options),
      respondWith: promise => { response = promise; },
      waitUntil: promise => pending.push(promise),
    });
    await Promise.all(pending);
    return response;
  }
  return { dispatch, install: handlers.install, cache, caches };
}

describe('service worker', () => {
  it.each(['https://site.example/', production])('pre-caches only the initial page under %s', async scope => {
    const { install, cache } = createWorker(vi.fn(), scope);
    let installation;
    install({ waitUntil: promise => { installation = promise; } });
    await installation;
    const assets = cache.add.mock.calls.map(([url]) => url);
    expect(assets).toContain(scope);
    expect(assets).toContain(scope + 'index.html');
    expect(assets).toContain(scope + 'js/home.js');
    expect(assets).toContain(scope + 'static/images/default-avatar.webp');
    expect(assets.every(asset => asset.startsWith(scope))).toBe(true);
    expect(assets.join(' ')).not.toMatch(/\/bgm\/|\/wallpapers\/|\/(?:bundle\.min|cloud|comments|admin)\.js/);
  });

  it.each([
    ['https://cdn.example/script.js'], ['/other-site/'], ['data/admin-overrides.json'],
    ['reset-password.html?code=example'], ['index.html', { headers: { authorization: 'example' } }],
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

  it.each(['', 'data/articles.json', 'data/anime-news.json'])('prefers a fresh %s and saves it', async path => {
    const { dispatch, cache } = createWorker(vi.fn().mockResolvedValue(new Response('current')));
    cache.match.mockResolvedValue(new Response('previous'));
    expect(await (await dispatch(path)).text()).toBe('current');
    expect(await cache.put.mock.calls[0][1].text()).toBe('current');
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
    expect(await (await dispatch('js/main.js')).text()).toBe('cached script');
    expect(cache.put).not.toHaveBeenCalled();
  });
});

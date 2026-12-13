import { beforeAll, afterAll, expect, it, vi } from 'vitest';

let createCache;
beforeAll(async () => {
  vi.stubGlobal('window', document.defaultView);
  ({ createCache } = await import('../js/cache.mjs'));
});
afterAll(() => vi.unstubAllGlobals());

it('coalesces concurrent requests and prevents a late response from restoring an old session', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const fetcher = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const cache = createCache(fetcher, 10000);
  const initial = cache.get();
  const concurrent = cache.get();
  cache.invalidate();
  const current = cache.get();
  second.resolve('current');
  expect(await current).toBe('current');
  first.resolve('old');
  expect(await Promise.all([initial, concurrent, cache.get()])).toEqual(['current', 'current', 'current']);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('does not clear an in-flight refresh when a previous request finishes', async () => {
  const stale = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  const fetcher = vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
  const cache = createCache(fetcher, 10000);
  const original = cache.get();
  const forced = cache.get(true);
  stale.resolve('old');
  await new Promise(resolve => setTimeout(resolve, 0));
  const concurrent = cache.get();
  fresh.resolve('current');
  expect(await Promise.all([original, forced, concurrent])).toEqual(['current', 'current', 'current']);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

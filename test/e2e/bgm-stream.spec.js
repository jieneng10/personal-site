import { expect, test } from '@playwright/test';

test('缓冲充足时只预取下一首的首段，省流、循环或余量不足时跳过', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.goto('/index.html');
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  const results = await page.evaluate(async () => {
    const results = [], requests = [];
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (String(url).includes('/static/bgm/')) requests.push([String(url).split('/').pop(), options?.headers?.Range]);
      return original(url, options);
    };
    const connection = { saveData: true, effectiveType: '4g' };
    Object.defineProperty(navigator, 'connection', { value: connection });
    let end = 50;
    Object.defineProperties(bgmAudio, {
      paused: { value: false }, readyState: { value: 4 }, duration: { value: 210 },
      currentTime: { value: 10 }, buffered: { value: { length: 1, start: () => 0, end: () => end } },
    });
    function progress() {
      bgmAudio.dispatchEvent(new Event('progress'));
      results.push(requests.length);
    }
    progress();
    connection.saveData = false;
    bgmAudio.loop = true;
    progress();
    bgmAudio.loop = false;
    end = 16;
    progress();
    end = 50;
    progress();
    progress();
    return { results, requests };
  });
  expect(results.results).toEqual([0, 0, 0, 1, 1]);
  expect(results.requests).toEqual([['snow.mp3', 'bytes=0-262143']]);
  await page.waitForFunction(async () =>
    !!await caches.match(new URL('static/bgm/stream/snow.mp3?audio-part=0-262143', document.baseURI)));
});

test('内置音乐跨段播放、拖动至末尾并自动切歌', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', '分段优化只对 Chromium 生效');
  await page.route(/^https:/, route => route.abort());
  await page.goto('/index.html');
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  const ranges = [];
  page.on('response', response => {
    if (response.url().endsWith('/desir.mp3') && response.fromServiceWorker()) {
      ranges.push(response.headers()['content-range']);
    }
  });
  await page.locator('#bgmPlay').click();
  await page.waitForFunction(() => window.bgmAudio.currentTime > 0.25);
  expect(ranges[0]).toMatch(/^bytes 0-262143\//);
  await page.evaluate(() => { window.bgmAudio.currentTime = 15; });
  await page.waitForFunction(() => window.bgmAudio.currentTime > 16.8);
  expect(ranges.some(range => range?.startsWith('bytes 262144-'))).toBe(true);
  await page.locator('#bgmPlay').click();
  expect(await page.evaluate(() => window.bgmAudio.paused)).toBe(true);
  await page.locator('#bgmPlay').click();
  await page.waitForFunction(() => window.bgmAudio.currentTime > 17.2);
  await page.evaluate(() => { window.bgmAudio.currentTime = window.bgmAudio.duration - 1; });
  await page.waitForFunction(() => window.bgmAudio.currentSrc.endsWith('/snow.mp3') &&
    window.bgmAudio.currentTime > 0.1);
  await page.locator('#bgmNext').click();
  await page.waitForFunction(() => window.bgmAudio.currentSrc.endsWith('/riya_one.mp3') &&
    window.bgmAudio.currentTime > 0.1);
});

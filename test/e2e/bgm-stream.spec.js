import { expect, test } from '@playwright/test';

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

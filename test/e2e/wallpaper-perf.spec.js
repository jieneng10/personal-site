import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('快速划过一排壁纸不会逐张下载', async ({ page }) => {
  const downloads = [];
  page.on('request', r => {
    if (/wallpapers\/[3-6]\.webp/.test(r.url())) downloads.push(r.url());
  });
  await page.route(/^https:/, route => route.abort());
  await page.goto('/index.html');
  await page.locator('.wp-dot').evaluateAll(dots => {
    for (const dot of dots.slice(2, 6)) {
      dot.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      dot.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    }
  });
  await page.waitForTimeout(250);
  expect(downloads).toEqual([]);
});

test('开始播放音乐时，切图可以复用正在下载的下一张壁纸', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'connection', { value: { effectiveType: '4g' } });
  });
  let release;
  let downloads = 0;
  const canceled = [];
  page.on('requestfailed', request => {
    if (request.url().endsWith('/wallpapers/2.webp')) canceled.push(request.failure());
  });
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/wallpapers/2.webp', async route => {
    ++downloads;
    await gate;
    await route.continue().catch(() => {});
  });
  await page.goto('/index.html', { waitUntil: 'domcontentloaded' });
  try {
    await expect.poll(() => downloads).toBe(1);
    await page.locator('#bgmPlay').click();
    await page.waitForFunction(() => bgmAudio.currentTime > 0.1);
    await page.evaluate(() => { window.pendingSwitch = window.applyWallpaper(1); });
    // 路由拦截会禁用浏览器缓存，CSS 应用后可能再请求。只核对下载中是否复用。
    await page.waitForTimeout(150);
    expect(downloads).toBe(1);
  } finally {
    release();
  }
  await page.evaluate(() => window.pendingSwitch);
  await expect(page.locator('.wp-dot.active')).toHaveAttribute('data-wp-idx', '1');
  expect(canceled).toEqual([]);
});

test('壁纸连点只应用最后一张，失败不覆盖当前背景', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'connection', { value: { saveData: true } });
  });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/wallpapers/3.webp', async route => {
    await gate;
    await route.continue().catch(() => {});
  });
  await page.route('**/wallpapers/5.webp', route => route.abort());
  await page.goto('/index.html');
  const started = page.waitForRequest('**/wallpapers/3.webp');
  await page.evaluate(() => { window.pendingSwitch = window.applyWallpaper(2); });
  await started;
  try {
    await page.evaluate(() => window.applyWallpaper(3));
    await expect(page.locator('.wp-dot.active')).toHaveAttribute('data-wp-idx', '3');
  } finally {
    release();
  }
  await page.evaluate(() => window.pendingSwitch);
  await page.evaluate(() => window.applyWallpaper(4));
  expect(await page.evaluate(() => document.body.style.backgroundImage)).toContain('/4.webp');
  expect(await page.evaluate(() => localStorage.getItem('wallpaperIdx'))).toBe('3');
  await expect(page.locator('.wp-dot[aria-pressed=true]')).toHaveAttribute('data-wp-idx', '3');
});

test('空闲时只预热下一张，省流和播放中不预热', async ({ page }) => {
  const requests = new Set();
  page.on('request', r => {
    if (r.url().includes('/wallpapers/')) requests.add(r.url().split('/').pop());
  });
  await page.route(/^https:/, route => route.abort());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'connection', { value: { saveData: true, effectiveType: '4g' } });
  });
  await page.goto('/index.html');
  await page.waitForTimeout(1150);
  expect([...requests]).toEqual(['1.webp']);
  await page.evaluate(() => { navigator.connection.saveData = false; });
  await page.locator('#bgmPlay').click();
  await page.waitForFunction(() => bgmAudio.currentTime > 0.1);
  await page.evaluate(() => window.applyWallpaper(2));
  await page.waitForTimeout(1150);
  expect([...requests]).toEqual(['1.webp', '3.webp']);
  await page.locator('#bgmPlay').click();
  await expect.poll(() => [...requests]).toEqual(['1.webp', '3.webp', '4.webp']);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.applyWallpaper(3));
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--current-wallpaper'))).toContain('/4.webp');
  expect(await page.locator('#bgLayer').evaluate(layer => layer.getAnimations().length)).toBe(0);
});

import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.goto('/index.html');
  await page.locator('#bgmPlaylistBtn').click();
});

test('歌单弹窗键盘焦点包含滑块且不跳到背景', async ({ page }) => {
  const close = page.locator('#btnBgmModalClose');
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('#bgmPlaylist .track-name').last()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#bgmQuality')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#bgmModalProgressWrap')).toBeFocused();
  await page.locator('#bgmModalNext').focus();
  await page.keyboard.press('Tab');
  await expect(page.locator('#bgmModalVolume')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#bgmPlaylistBtn')).toBeFocused();
});

test('音乐列表和底栏共用播放状态，缓冲时保留曲名，关闭后继续播放', async ({ page }) => {
  const name = 'Arte Refact - DESIR';
  await expect(page.locator('#bgmCount')).toHaveText('3');
  await expect(page.locator('#bgmPlaylist .track-source')).toHaveText(['内置', '内置', '内置']);
  await expect(page.locator('#bgmPlaylist .track-name[aria-current=true]')).toHaveText(name);
  await expect(page.locator('#bgmModalTrackName')).toHaveText(name);
  await expect(page.locator('#bgmModal')).toHaveAttribute('data-playback', 'idle');
  expect(await page.evaluate(() => bgmAudio.src)).toBe('');

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/static/bgm/**', async route => { await gate; await route.continue(); });
  try {
    await page.locator('#bgmModalPlay').click();
    await expect(page.locator('#bgmPlayer')).toHaveAttribute('data-playback', 'loading');
    await expect(page.locator('#bgmModalStatus')).toContainText('加载');
    await expect(page.locator('#bgmTrackName')).toHaveText(name);
  } finally {
    release();
  }
  await page.waitForFunction(() => bgmAudio.currentTime > 0.1);
  await expect(page.locator('#bgmModal')).toHaveAttribute('data-playback', 'playing');
  await expect(page.locator('#bgmPlay')).toHaveAttribute('aria-label', '暂停');
  await expect.poll(() => page.locator('#bgmModalBufferBar').evaluate(el => parseFloat(el.style.width))).toBeGreaterThan(0);
  await page.evaluate(() => bgmAudio.dispatchEvent(new Event('waiting')));
  await expect(page.locator('#bgmStatus')).toContainText('缓冲');
  await expect(page.locator('#bgmModalTrackName')).toHaveText(name);
  await page.evaluate(() => bgmAudio.dispatchEvent(new Event('playing')));
  await page.locator('#bgmModalNext').click();
  await expect(page.locator('#bgmPlaylist .current .track-index')).toHaveText('02');
  await expect(page.locator('#bgmTrackName')).toHaveText('雪 - May day+');
  await page.locator('#bgmModalPrev').click();
  await expect(page.locator('#bgmModalTrackName')).toHaveText(name);
  await page.keyboard.press('Escape');
  await expect(page.locator('#bgmPlaylistBtn')).toBeFocused();
  await page.waitForFunction(() => bgmAudio.currentTime > 0.1 && !bgmAudio.paused);
  await page.locator('#bgmPlay').click();
  await expect(page.locator('#bgmModal')).toHaveAttribute('data-playback', 'paused');
});

test('加载失败时保留曲名，点击播放可以重试', async ({ page }) => {
  const files = '**/static/bgm/**';
  await page.route(files, route => route.fulfill({ status: 404 }));
  await page.locator('#bgmModalPlay').click();
  await expect(page.locator('#bgmPlayer')).toHaveAttribute('data-playback', 'error');
  await expect(page.locator('#bgmModalStatus')).toHaveText('播放失败');
  await expect(page.locator('#bgmModalTrackName')).toHaveText('Arte Refact - DESIR');
  await expect(page.locator('#bgmModalPlay')).toHaveAttribute('aria-label', '播放');
  await page.unroute(files);
  await page.locator('#bgmModalPlay').click();
  await expect(page.locator('#bgmModal')).toHaveAttribute('data-playback', 'playing');
  await page.waitForFunction(() => bgmAudio.currentTime > 0.1);
});

test('窄屏下从更多菜单进入歌单，长曲名和滑块不会挤出弹窗', async ({ page }) => {
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 360, height: 760 });
  await page.locator('#btnMore').click();
  await page.locator('#btnMoreBgm').click();
  await page.locator('#bgmPlaylist .track-name').last().click();
  await expect(page.locator('#bgmModalTrackName')).toContainText('one of a kind');
  await expect(page.locator('#bgmModal')).toHaveAttribute('data-playback', 'playing');
  await expect(page.locator('#bgmModalVolume')).toBeVisible();
  const layout = await page.locator('#bgmModal .modal').evaluate(modal => {
    const play = modal.querySelector('#bgmModalPlay').getBoundingClientRect();
    const volume = modal.querySelector('#bgmModalVolume').getBoundingClientRect();
    return modal.scrollWidth <= modal.clientWidth + 1 && volume.left >= play.right;
  });
  expect(layout).toBe(true);
  await page.locator('#btnBgmModalClose').click();
  await expect(page.locator('#btnMore')).toBeFocused();
  await expect(page.locator('#bgmPlay')).toHaveAttribute('aria-label', '暂停');
});

test('键盘和鼠标调整进度，两处进度条同步，拖动中不重复跳转', async ({ page }) => {
  const slider = page.locator('#bgmModalProgressWrap');
  const dock = page.locator('#bgmProgressWrap');
  await expect(slider).toHaveAttribute('aria-disabled', 'true');
  await page.locator('#bgmModalPlay').click();
  await page.waitForFunction(() => bgmAudio.currentTime > 0.1);
  await page.locator('#bgmModalPlay').click();
  await expect(slider).toHaveAttribute('aria-disabled', 'false');
  await slider.press('Home');
  await slider.press('ArrowRight');
  await expect(dock).toHaveAttribute('aria-valuenow', '5');
  await expect(page.locator('#bgmModalCurrentTime')).toHaveText('0:05');
  await slider.press('PageUp');
  await expect(dock).toHaveAttribute('aria-valuenow', '26');
  await slider.scrollIntoViewIfNeeded();
  const { x, y, width, height } = await slider.boundingBox();
  await page.mouse.move(x + width * 0.2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width * 0.5, y + height / 2, { steps: 4 });
  await expect(dock).toHaveAttribute('aria-valuenow', '26');
  await page.mouse.up();
  await expect(dock).toHaveAttribute('aria-valuenow', /^10[7-9]$/);
  await expect(page.locator('#bgmModalPlay')).toHaveAttribute('aria-label', '播放');
  await page.locator('#btnBgmModalClose').click();
  await dock.press('Home');
  await expect(slider).toHaveAttribute('aria-valuenow', '0');
});

test('单曲循环和音量可以记住偏好，刷新页面不自动播放', async ({ page }) => {
  const repeat = page.locator('#bgmRepeat');
  await expect(repeat).toHaveAttribute('aria-pressed', 'false');
  await repeat.click();
  await page.locator('#bgmModalVolume').press('End');
  await expect(page.locator('#bgmVolume')).toHaveValue('100');
  await page.reload();
  await page.locator('#bgmPlaylistBtn').click();
  await expect(repeat).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#bgmModalVolume')).toHaveValue('100');
  expect(await page.evaluate(() => bgmAudio.loop && !bgmAudio.src && bgmAudio.paused)).toBe(true);
  await page.locator('#bgmModalPlay').click();
  await page.waitForFunction(() => bgmAudio.currentTime > 0.1);
  await page.evaluate(() => { bgmAudio.currentTime = bgmAudio.duration - 0.3; });
  await page.waitForFunction(() => bgmAudio.currentTime < 2 && !bgmAudio.seeking && !bgmAudio.paused);
  await expect(page.locator('#bgmPlaylist .current .track-index')).toHaveText('01');
  await repeat.click();
  expect(await page.evaluate(() => bgmAudio.loop)).toBe(false);
});

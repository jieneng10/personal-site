import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('内置音乐只在点播后请求，三首都能播放并暂停', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  const audio = [];
  page.on('request', request => {
    if (request.url().endsWith('.mp3')) audio.push(request.url().split('/').pop());
  });
  await page.goto('/index.html');
  await expect(page.locator('#bgmPlay')).toHaveAttribute('aria-label', '播放');
  await page.locator('#bgmPlaylistBtn').click();
  await expect(page.locator('#bgmPlaylist .track-name')).toHaveCount(3);
  await page.locator('#btnBgmModalClose').click();
  expect(audio).toEqual([]);
  for (const [name, duration] of [['desir.mp3', 217], ['snow.mp3', 250], ['riya_one.mp3', 354]]) {
    await page.locator(name === 'desir.mp3' ? '#bgmPlay' : '#bgmNext').click();
    await page.waitForFunction(file => window.bgmAudio.currentSrc.endsWith(file) &&
      window.bgmAudio.currentTime > 0 && Number.isFinite(window.bgmAudio.duration), name);
    expect(audio.at(-1)).toBe(name);
    expect(await page.evaluate(() => bgmAudio.currentSrc)).toContain('/static/bgm/stream/');
    expect(await page.evaluate(() => Math.round(bgmAudio.duration))).toBe(duration);
  }
  await page.locator('#bgmPlay').click();
  expect(await page.evaluate(() => window.bgmAudio.paused)).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem('bgmTrackIdx'))).toBe('2');
});

test('切换内置音质保留进度、暂停状态和下次播放偏好', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.goto('/index.html');
  await page.locator('#bgmPlay').click();
  await page.waitForFunction(() => bgmAudio.currentTime > 0.15);
  expect(await page.evaluate(() => bgmAudio.currentSrc)).toMatch(/\/bgm\/stream\/desir\.mp3$/);
  await page.evaluate(() => { bgmAudio.currentTime = 22; });
  await page.waitForFunction(() => bgmAudio.currentTime > 22.1);
  await page.locator('#bgmPlaylistBtn').click();
  const quality = page.locator('#bgmQuality');
  await quality.selectOption('original');
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/bgm/desir.mp3') &&
    !bgmAudio.paused && bgmAudio.readyState >= 3 && bgmAudio.currentTime >= 22);
  await page.locator('#btnBgmModalClose').click();
  await page.locator('#bgmPlay').click();
  await page.locator('#bgmPlaylistBtn').click();
  await quality.selectOption('stream');
  expect(await page.evaluate(() => bgmAudio.paused)).toBe(true);
  await page.locator('#btnBgmModalClose').click();
  await page.locator('#bgmPlay').click();
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/stream/desir.mp3') &&
    !bgmAudio.paused && bgmAudio.readyState >= 3 && bgmAudio.currentTime >= 22);
  await page.locator('#bgmPlaylistBtn').click();
  await quality.selectOption('original');
  await page.reload();
  await expect(quality).toHaveValue('original');
  expect(await page.evaluate(() => bgmAudio.paused && !bgmAudio.src)).toBe(true);
});

test('内置流畅版缺失时自动使用原曲且不会重复请求', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  let attempts = 0;
  await page.route('**/bgm/stream/desir.mp3', route => {
    ++attempts;
    return route.fulfill({ status: 404 });
  });
  await page.goto('/index.html');
  await page.locator('#bgmPlay').click();
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/bgm/desir.mp3') && bgmAudio.currentTime > 0);
  expect(attempts).toBe(1);
});

async function slowPlaylist(page) {
  await page.addInitScript(() => {
    window.played = [];
    HTMLMediaElement.prototype.load = () => {};
    HTMLMediaElement.prototype.play = async function() { window.played.push(this.src); };
    window.supabase = { createClient: () => ({
      auth: { getSession: async () => ({ data: {} }), onAuthStateChange() {} },
      storage: { from: () => ({ getPublicUrl: () => ({ data: { publicUrl: '/cloud.mp3' } }) }) },
      from() {
        return {
          select() { return this; },
          eq(key, value) { this[key] = value; return this; },
          order() { return this; },
          then(resolve) {
            if (this.category !== 'bgm') return resolve({ data: [] });
            window.finishPlaylist = () => resolve({ data: [{ id: 42, name: '云端歌曲', storage_path: 'song' }] });
          },
        };
      },
    }) };
  });
}

test('云端歌单缓慢时本地歌曲可立即恢复，补齐列表后按曲目编号继续播放', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.goto('/index.html');
  await page.evaluate(async () => {
    // 只为本次测试写入一个本地歌曲条目，模拟先前它在两首云端歌曲之后。
    await window.saveToLocalDB('tracks', [{
      name: '本地歌曲', type: 'audio/mpeg', data: new Uint8Array([1, 2, 3]).buffer,
    }]);
    const local = (await window.getAllTracks()).find(t => t.name === '本地歌曲');
    localStorage.setItem('bgmTrackId', local.id);
    window.currentTrackIdx = 5;
  });
  await slowPlaylist(page);
  await page.reload();
  await page.locator('#bgmPlay').click();
  await expect.poll(() => page.evaluate(() => window.played[0])).toMatch(/^blob:/);
  await page.locator('#bgmPlaylistBtn').click();
  await expect(page.locator('#bgmPlaylist .current')).toContainText('本地歌曲');
  await page.locator('#bgmPlaylist .current .track-name').focus();
  await page.waitForFunction(() => typeof window.finishPlaylist === 'function');
  await page.evaluate(() => window.finishPlaylist());
  await expect(page.locator('#bgmPlaylist .current')).toHaveAttribute('data-track-index', '4');
  await expect(page.locator('#bgmPlaylist .current .track-name')).toBeFocused();
  await expect(page.locator('#bgmTrackName')).toHaveText('本地歌曲');
  expect(await page.evaluate(() => window.played.length)).toBe(1);
});

test('慢网切歌仅循环当前列表，省流模式下等到打开歌单再查云端', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await slowPlaylist(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'connection', { value: { saveData: true } });
  });
  await page.goto('/index.html');
  await page.locator('#bgmPrev').click();
  expect(await page.evaluate(() => window.played[0])).toMatch(/riya_one\.mp3$/);
  await page.evaluate(() => window.bgmAudio.dispatchEvent(new Event('playing')));
  expect(await page.evaluate(() => typeof window.finishPlaylist)).toBe('undefined');
  await page.locator('#bgmPlaylistBtn').click();
  await page.waitForFunction(() => typeof window.finishPlaylist === 'function');
  await page.locator('#btnBgmModalClose').click();
  await page.locator('#bgmNext').click();
  expect(await page.evaluate(() => window.played[1])).toMatch(/desir\.mp3$/);
  await page.evaluate(() => window.finishPlaylist());
  await expect(page.locator('#bgmPlaylist .track-name')).toHaveCount(4);
  await page.locator('#bgmPrev').click();
  expect(await page.evaluate(() => window.played[2])).toMatch(/cloud\.mp3$/);
});

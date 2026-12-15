import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('内置音乐只在点播后请求，三首都能播放并暂停', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  const audio = [];
  page.on('request', request => {
    if (/\.(mp3|m4a)$/.test(request.url())) audio.push(request.url().split('/').pop());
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

test('实测本站资源加载缓慢时优先省流，手选音质优先于自动判断', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.goto('/index.html');
  test.skip(!await page.evaluate(() => bgmAudio.canPlayType('audio/mp4; codecs="mp4a.40.2"')), '浏览器不支持 AAC');
  await page.evaluate(() => {
    const getEntries = performance.getEntriesByType.bind(performance);
    performance.getEntriesByType = type => type !== 'resource' ? getEntries(type) : [{
      name: new URL('static/wallpapers/1.webp', document.baseURI).href,
      transferSize: 160000, encodedBodySize: 159700, duration: 8000,
    }];
  });
  await page.locator('#bgmPlay').click();
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/lite/desir.m4a') && bgmAudio.currentTime > 0.1);
  await page.evaluate(() => { bgmAudio.currentTime = 32; });
  await page.waitForFunction(() => bgmAudio.currentTime > 32.1);
  await page.locator('#bgmPlaylistBtn').click();
  await page.locator('#bgmQuality').selectOption('stream');
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/stream/desir.mp3') && bgmAudio.currentTime > 32);
  await page.locator('#btnBgmModalClose').click();
  await page.locator('#bgmNext').click();
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/stream/snow.mp3') && bgmAudio.currentTime > 0);
});

test('首次访问响应慢时直接使用省流版，缓存命中和外站耗时不计入判断', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.goto('/index.html');
  test.skip(!await page.evaluate(() => bgmAudio.canPlayType('audio/mp4; codecs="mp4a.40.2"')), '浏览器不支持 AAC');
  await page.evaluate(() => {
    const slow = { duration: 5000, encodedBodySize: 20000, transferSize: 20000 };
    const base = new URL('js/', document.baseURI).href;
    window.pageTransfer = { transferSize: 0, startTime: 0, responseStart: 3300 };
    performance.getEntriesByType = type => type === 'navigation' ? [window.pageTransfer] : [
      { ...slow, name: 'https://elsewhere.example/js/other.js' },
      { ...slow, name: base + 'main.js' },
      { ...slow, name: base + 'bgm.js', transferSize: 0 },
    ];
  });
  await page.locator('#bgmPlay').click();
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/stream/desir.mp3') && bgmAudio.currentTime > 0);
  await page.evaluate(() => { window.pageTransfer.transferSize = 10000; });
  await page.locator('#bgmNext').click();
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/lite/snow.m4a') && bgmAudio.currentTime > 0);
  await expect(page.locator('#bgmQuality')).toHaveValue('auto');
});

test('无法使用省流版时回退到流畅版，保留自动偏好', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'connection', { value: { saveData: true } });
    HTMLMediaElement.prototype.canPlayType = () => 'probably';
  });
  await page.route('**/lite/desir.m4a', route => route.fulfill({ status: 404 }));
  await page.goto('/index.html');
  const triedLite = page.waitForRequest('**/lite/desir.m4a');
  await page.locator('#bgmPlay').click();
  await triedLite;
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/stream/desir.mp3') && bgmAudio.currentTime > 0);
  await expect(page.locator('#bgmQuality')).toHaveValue('auto');
});

test('持续缓冲时自动切换省流版，沿用播放位置', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.goto('/index.html');
  test.skip(!await page.evaluate(() => bgmAudio.canPlayType('audio/mp4; codecs="mp4a.40.2"')), '浏览器不支持 AAC');
  await page.locator('#bgmPlay').click();
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/stream/desir.mp3') && bgmAudio.currentTime > 0.6);
  await page.evaluate(() => {
    // 模拟持续缺数据，转码文件仍由浏览器真实加载和解码。
    Object.defineProperty(bgmAudio, 'readyState', { value: 2, configurable: true });
    bgmAudio.addEventListener('emptied', () => { delete bgmAudio.readyState; }, { once: true });
    bgmAudio.dispatchEvent(new Event('waiting'));
  });
  await page.waitForFunction(() => bgmAudio.currentSrc.endsWith('/lite/desir.m4a') &&
    !bgmAudio.paused && bgmAudio.readyState >= 3);
  expect(await page.evaluate(() => bgmAudio.currentTime)).toBeGreaterThan(0.6);
  await expect(page.locator('#bgmQuality')).toHaveValue('auto');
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
  await expect(page.locator('#bgmQuality')).toBeHidden();
  await expect(page.locator('#bgmFileSource')).toHaveText('本地 · 原文件');
  await page.locator('#bgmPlaylist .current .track-name').focus();
  await page.waitForFunction(() => typeof window.finishPlaylist === 'function');
  await page.evaluate(() => window.finishPlaylist());
  await expect(page.locator('#bgmPlaylist .current')).toHaveAttribute('data-track-index', '4');
  await expect(page.locator('#bgmPlaylist .current .track-name')).toBeFocused();
  await expect(page.locator('#bgmTrackName')).toHaveText('本地歌曲');
  expect(await page.evaluate(() => window.played.length)).toBe(1);
  await page.locator('#bgmPlaylist .track-name').first().click();
  await expect(page.locator('#bgmQuality')).toBeVisible();
  await expect(page.locator('#bgmFileSource')).toBeHidden();
});

test('慢网切歌仅循环当前列表，省流模式下等到打开歌单再查云端', async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await slowPlaylist(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'connection', { value: { saveData: true } });
  });
  await page.goto('/index.html');
  await page.locator('#bgmPrev').click();
  const extension = await page.evaluate(() => bgmAudio.canPlayType('audio/mp4; codecs="mp4a.40.2"') ? 'm4a' : 'mp3');
  expect(await page.evaluate(() => window.played[0])).toContain('riya_one.' + extension);
  await page.evaluate(() => window.bgmAudio.dispatchEvent(new Event('playing')));
  expect(await page.evaluate(() => typeof window.finishPlaylist)).toBe('undefined');
  await page.locator('#bgmPlaylistBtn').click();
  await page.waitForFunction(() => typeof window.finishPlaylist === 'function');
  await page.locator('#btnBgmModalClose').click();
  await page.locator('#bgmNext').click();
  expect(await page.evaluate(() => window.played[1])).toContain('desir.' + extension);
  await page.evaluate(() => window.finishPlaylist());
  await expect(page.locator('#bgmPlaylist .track-name')).toHaveCount(4);
  await page.locator('#bgmPrev').click();
  expect(await page.evaluate(() => window.played[2])).toMatch(/cloud\.mp3$/);
});

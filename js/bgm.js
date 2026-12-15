// ==================== BGM Player ====================
//
// 【这个文件是什么】
//   个人站点的背景音乐（BGM）播放器模块。
//   负责曲目加载（默认曲目 + Supabase 云端 + IndexedDB 本地）、播放控制、
//   播放列表 UI 渲染、音频文件上传（云端/本地）、以及相关的 DOM 事件绑定。
//
// 【数据流向】
//   曲目来源有三层，按优先级拼合：
//     1. DEFAULT_BGMS（硬编码的默认曲目，始终存在）
//     2. Supabase user_files 表（category='bgm'，登录用户或 guest 上传）
//     3. IndexedDB PersonalSiteDB.tracks（未登录时落地的本地曲目）
//   → _fetchAllTracks() 合并三者 → createCache 包装为 30 秒缓存
//   → getAllTracks() 供播放器/播放列表调用
//
// 【与 window 全局变量的关系】
//   - 读取 window.sb（Supabase 客户端）、window._isLoggedIn（登录状态）
//   - 读取 window.createCache（缓存工厂，来自 cache.js）
//   - 读取 window.EventBus（跨模块事件总线，来自 event-bus.js）
//   - 调用 window.sbPublicUrl / sbStoragePath / sbUpload / sbDelete / saveToLocalDB
//     （来自 supabase.js / shared.js）
//   - 调用 window.showLoading / hideLoading / showToast / escHtml / safeSetItem
//     （来自 cache.js / shared.js）
//   - 调用 window.getCachedUser（来自 supabase.js）
//   - 向 window 导出：DEFAULT_BGMS, getAllTracks, playCurrentTrack,
//     renderBGMPlaylist, bindBGMEvents, deleteBGMById, bgmPlayIdx,
//     invalidateTrackCache, currentTrackIdx (getter/setter), bgmAudio (getter)
//
// 【为什么用 ES Module】
//   ESM 自动提供模块作用域：顶级 var/function 不会污染全局命名空间。
//   内部变量 currentTrackIdx、bgmAudio 等自动模块私有。
//   通过 window 导出的 API 供尚未迁移到 ESM 的旧模块兼容调用。

import { sb, sbStoragePath, sbUpload, sbPublicUrl, sbDelete, saveToLocalDB, getCachedUser, showLoading, hideLoading, showToast, escHtml } from './supabase.mjs';
import { createCache } from './cache.mjs';
import { safeSetItem } from './config.mjs';
import { tSync } from './i18n.js';

// =========================================================================
// 默认曲目列表
// =========================================================================

/**
 * 硬编码的默认 BGM 曲目。
 * 即使没有网络、没有登录、没有本地文件，这些曲目也始终可用。
 *
 * @type {{ name: string, path: string }[]}
 */
var DEFAULT_BGMS = [
  { name: 'Arte Refact - DESIR', path: 'static/bgm/desir.mp3' },
  { name: '雪 - May day+', path: 'static/bgm/snow.mp3' },
  { name: 'riya - one of a kind (Acoustic Version)', path: 'static/bgm/riya_one.mp3' },
];

// =========================================================================
// 模块内部状态（闭包私有，外部不可直接访问）
// =========================================================================

// 启动只读取本地偏好，内置曲目可直接响应播放手势。
var defaultTracks = DEFAULT_BGMS.map(function(b, i) {
  return { id: 'default_bgm_' + i, name: b.name, path: b.path, url: b.path, isDefault: true };
});
var currentTrackIdx = Number(localStorage.getItem('bgmTrackIdx'));
if (!Number.isSafeInteger(currentTrackIdx) || currentTrackIdx < 0) currentTrackIdx = 0;
var selectedTrack = defaultTracks[currentTrackIdx];
// 云端曲目数量会变，不能仅靠上次的列表下标恢复本地歌曲。
var savedTrackId = localStorage.getItem('bgmTrackId');
var playlistTracks = defaultTracks;
var playlistReady = false;
var playGeneration = 0;
var localTrackUrls = new Map();
var musicQuality = localStorage.getItem('bgmQuality');
if (!['original', 'stream', 'lite'].includes(musicQuality)) musicQuality = 'auto';
var unavailableStreams = new Set();
var preferLite = false;
var bufferingTimer;
var preparedNext = '';

var bgmAudio = new Audio();
bgmAudio.loop = localStorage.getItem('bgmRepeat') === 'one';
var supportsLite = !!bgmAudio.canPlayType('audio/mp4; codecs="mp4a.40.2"');
var savedVolume = parseFloat(localStorage.getItem('bgmVolume'));
bgmAudio.volume = savedVolume >= 0 && savedVolume <= 1 ? savedVolume : 0.4;
bgmAudio.preload = 'none';
// 避免 Web Audio 将跨域云端音频静音。
bgmAudio.crossOrigin = 'anonymous';

// =========================================================================
// 数据获取层（由 createCache 包装）
// =========================================================================

/**
 * @typedef {object} TrackItem
 * @property {string|number} id       - 曲目标识（Supabase 用数字 id，本地用 local_ 前缀字符串）
 * @property {string}        name     - 曲目显示名
 * @property {string}        url      - 可播放的音频 URL（或默认曲目的相对路径）
 * @property {string}        [path]   - 相对路径（仅默认曲目）
 * @property {boolean}       [isDefault] - 是否为默认曲目（默认曲目不可删除）
 */

/**
 * _fetchAllTracks —— 获取所有音频曲目。
 *
 * 【它做什么】
 *   从三个来源获取曲目并按顺序合并：默认曲目 → Supabase 云端 → IndexedDB 本地。
 *   这是整个 BGM 模块的"数据源"函数。
 *
 * 【数据流向】
 *   1. DEFAULT_BGMS 直接映射为 TrackItem[]
 *   2. 如果 sb 存在，查询 Supabase user_files 表（category='bgm', published=true）
 *      → 用 sbPublicUrl() 构造公开访问 URL
 *   3. 并发从 IndexedDB PersonalSiteDB.tracks 读取本地文件
 *      → 用 URL.createObjectURL(blob) 构造临时 URL
 *   4. 三者在内存中拼接，不做持久化去重
 *
 * 【输入】
 *   无参数。依赖全局 sb、window._isLoggedIn、IndexedDB。
 *
 * 【输出】
 *   Promise<TrackItem[]> — 所有可用曲目的数组。
 *
 * 【调用者】
 *   getAllTracks()（内部）、track cache 的 factory 函数。
 *
 * 【为什么这么做】
 *   三层优先级确保用户在离线、未登录、无数据时仍能听到默认曲目。
 *   云端和本地数据不做去重——因为三条数据源的来源不同，不应互相覆盖。
 */
async function _fetchAllTracks() {
  var [cloudTracks, localTracks] = await Promise.all([_fetchCloudTracks(), localTrackCache.get()]);
  return defaultTracks.concat(cloudTracks, localTracks);
}

async function _fetchCloudTracks() {
  // Supabase cloud (RLS auto-filters)
  if (sb) {
    try {
      var query = sb.from('user_files')
        .select('id,name,storage_path')
        .eq('category', 'bgm')
        .eq('published', true)
        .order('created_at');
      if (query.abortSignal && window.AbortSignal?.timeout) query = query.abortSignal(window.AbortSignal.timeout(5000));
      var result = await query;
      return (result.data || []).map(function(t) {
        return { id: t.id, name: t.name, url: sbPublicUrl('bgm', t.storage_path) };
      });
    } catch (e) { /* cloud unavailable — skip */ }
  }

  return [];
}

// 上次选中本地歌曲时可直接读取，无需等待远程查询。
var localTrackCache = createCache(() => _readLocalTracks().catch(() => []), 30000);

/**
 * _trackCache —— 曲目列表缓存。
 *
 * 【它做什么】
 *   用 createCache 包装 _fetchAllTracks，缓存 30 秒。
 *   30 秒内重复调用 getAllTracks() 直接返回缓存，不重新查数据库。
 *
 * 【为什么 30 秒】
 *   曲目列表变更不频繁（用户上传/删除时才变），30 秒足够覆盖一次页面交互周期。
 *   太短则缓存无意义，太长则上传后列表不刷新。
 */
var _trackCache = createCache
  ? createCache(_fetchAllTracks, 30000)
  : null;

/**
 * getAllTracks —— 获取所有可用曲目（带缓存）。
 *
 * 【它做什么】
 *   返回合并后的曲目列表。优先走缓存，缓存不存在/过期则直接调用 _fetchAllTracks。
 *
 * 【输入】
 *   无。
 *
 * 【输出】
 *   Promise<TrackItem[]> — 所有曲目。
 *
 * 【调用者】
 *   playCurrentTrack()、playNextTrack()、playPrevTrack()、renderBGMPlaylist()、
 *   deleteBGMById()、handleBGMFiles()。
 *   也通过 window.getAllTracks 暴露给外部（如 admin.js 调用刷新列表）。
 *
 * 【副作用】
 *   无副作用。纯读操作。
 */
async function getAllTracks() {
  if (_trackCache) return _trackCache.get();
  return _fetchAllTracks();
}

/**
 * invalidateTrackCache —— 使曲目缓存失效。
 *
 * 【它做什么】
 *   清空 _trackCache，下次调用 getAllTracks() 时强制重新获取。
 *
 * 【调用者】
 *   handleBGMFiles()（上传后）、deleteBGMById()（删除后）、
 *   EventBus 'cache:invalidate:tracks' 事件回调（admin.js 触发）。
 *
 * 【为什么单独抽一个函数】
 *   因为多处需要刷新缓存，且通过 window.invalidateTrackCache 暴露给外部模块
 *   （如 admin.js 管理员操作后需要刷新前端曲目列表）。
 */
function invalidateTrackCache() {
  playlistReady = false;
  localTrackCache.invalidate();
  if (_trackCache) _trackCache.invalidate();
}

// =========================================================================
// IndexedDB 辅助函数 —— 本地曲目读写删
// =========================================================================

/**
 * _readLocalTracks —— 从 IndexedDB 读取本地保存的音频文件。
 *
 * 【它做什么】
 *   打开 PersonalSiteDB 数据库，读取 tracks object store 中的所有记录，
 *   将每条记录的 ArrayBuffer 包装成 Blob → Object URL，返回 TrackItem 数组。
 *
 * 【数据流向】
 *   IndexedDB PersonalSiteDB.tracks → ArrayBuffer → Blob → URL.createObjectURL()
 *   → TrackItem[]（id 前缀 'local_' 以区分云端数据）
 *
 * 【输入】
 *   无。
 *
 * 【输出】
 *   Promise<TrackItem[]> — IndexedDB 中的本地曲目列表。
 *
 * 【调用者】
 *   _fetchAllTracks()。
 *
 * 【为什么用 Object URL 而不是 base64】
 *   音频文件可能很大（几 MB 到几十 MB），Object URL 是浏览器原生的 blob 引用，
 *   不占用 JS 堆内存，性能远优于 base64 转换。
 */
async function _readLocalTracks() {
  var db = await new Promise(function(res, rej) {
    var req = indexedDB.open(window.DB_NAME || 'PersonalSiteDB');
    req.onsuccess = function(e) { res(e.target.result); };
    req.onerror = function() { rej(req.error); };
  });
  if (!db.objectStoreNames.contains('tracks')) { db.close(); return []; }
  var rows = await new Promise(function(res, rej) {
    try {
      var tx = db.transaction('tracks', 'readonly');
      var req = tx.objectStore('tracks').getAll();
      req.onsuccess = function() { res(req.result || []); };
      req.onerror = function() { rej(req.error); };
    } catch (e) { res([]); }
  });
  db.close();
  // 同一条本地音频在列表刷新和 A→B→A 切歌时共用 URL。删除对应记录后再释放。
  return rows.map(function(r) {
    var id = 'local_' + (r.id || r.addedAt);
    var key = db.name + ':' + id;
    if (!localTrackUrls.has(key)) {
      localTrackUrls.set(key, URL.createObjectURL(new Blob([r.data], { type: r.type || 'audio/mpeg' })));
    }
    return { id: id, name: r.name, url: localTrackUrls.get(key), isDefault: false };
  });
}

/**
 * _deleteLocalTrack —— 从 IndexedDB 删除指定曲目。
 *
 * 【它做什么】
 *   打开 PersonalSiteDB，在 tracks store 中删除指定 id 的记录。
 *
 * 【输入】
 *   id — 曲目标识（与 _readLocalTracks 生成的 id 匹配）
 *
 * 【输出】
 *   Promise<void>
 *
 * 【调用者】
 *   deleteBGMById()（当删除的是本地曲目时）。
 */
async function _deleteLocalTrack(id) {
  var key = Number(String(id).replace(/^local_/, ''));
  if (!Number.isSafeInteger(key) || key < 0) throw new Error('无效的本地曲目编号');
  var db = await new Promise(function(res, rej) {
    var req = indexedDB.open(window.DB_NAME || 'PersonalSiteDB');
    req.onsuccess = function(e) { res(e.target.result); };
    req.onerror = function() { rej(req.error); };
  });
  if (!db.objectStoreNames.contains('tracks')) { db.close(); return; }
  var tx = db.transaction('tracks', 'readwrite');
  tx.objectStore('tracks').delete(key);
  await new Promise(function(res, rej) {
    tx.oncomplete = res; tx.onerror = function() { rej(tx.error); };
  });
  db.close();
  var urlKey = db.name + ':' + id;
  if (localTrackUrls.has(urlKey)) {
    URL.revokeObjectURL(localTrackUrls.get(urlKey));
    localTrackUrls.delete(urlKey);
  }
}

// 频谱只在桌面播放、标签页可见且允许动画时绘制。
var spectrumDisabled = window.matchMedia('(max-width: 540px), (prefers-reduced-motion: reduce)');
var audioCtx, analyser, spectrumCtx, bins, spectrumFrame, lastFrame = 0;

function prepareSpectrum() {
  if (!audioCtx && !spectrumDisabled.matches && !document.hidden) {
    var AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    try {
      var canvas = document.createElement('canvas');
      canvas.id = 'bgmSpectrum';
      canvas.width = 128;
      canvas.height = 24;
      canvas.setAttribute('aria-hidden', 'true');
      canvas.style.cssText = 'opacity:.65;pointer-events:none';
      spectrumCtx = canvas.getContext('2d');
      if (!spectrumCtx) return;
      audioCtx = new AudioContext();
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 128;
      bins = new Uint8Array(analyser.frequencyBinCount);
      analyser.connect(audioCtx.destination);
      audioCtx.createMediaElementSource(bgmAudio).connect(analyser);
      document.getElementById('bgmPlayer').prepend(canvas);
    } catch (e) { spectrumCtx = null; }
  }
  if (audioCtx?.state === 'suspended') audioCtx.resume().catch(function() {});
}

function drawSpectrum(time) {
  spectrumFrame = requestAnimationFrame(drawSpectrum);
  if (time - lastFrame < 32) return;
  lastFrame = time;
  analyser.getByteFrequencyData(bins);
  spectrumCtx.clearRect(0, 0, 128, 24);
  spectrumCtx.fillStyle = '#efb3cb';
  for (var j = 0; j < 32; j++) {
    var height = 1 + bins[j] * 22 / 255;
    spectrumCtx.fillRect(j * 4, 24 - height, 3, height);
  }
}

function syncSpectrum() {
  if (!spectrumCtx) return;
  var visible = !spectrumDisabled.matches && !document.hidden && !bgmAudio.paused;
  spectrumCtx.canvas.hidden = !visible;
  if (!visible) {
    cancelAnimationFrame(spectrumFrame);
    spectrumFrame = null;
  } else if (!spectrumFrame) {
    spectrumFrame = requestAnimationFrame(drawSpectrum);
  }
}

// 底栏和歌单面板共用同一个音频对象。切换视图不会重新请求音频。
var playerViews = [];
var restoringTrack = false;
function syncPlayback(state) {
  if (!state) {
    if (bgmAudio.error) state = 'error';
    else if (restoringTrack) state = 'loading';
    else if (!bgmAudio.src) state = 'idle';
    else if (bgmAudio.paused) state = 'paused';
    else if (bgmAudio.readyState < 3) state = bgmAudio.currentTime ? 'buffering' : 'loading';
    else state = 'playing';
  }
  var status = {
    idle: '待播放', loading: tSync('bpm.loading'), buffering: tSync('bpm.buffering'),
    playing: '播放中', paused: '已暂停', error: '播放失败',
  }[state];
  var active = state === 'playing' || state === 'loading' || state === 'buffering';
  for (const view of playerViews) {
    if (view.root.dataset.playback === state) continue;
    view.root.dataset.playback = state;
    if (view.status) view.status.textContent = status;
    view.play.classList.toggle('playing', active);
    view.play.title = active ? '暂停' : '播放';
    view.play.setAttribute('aria-label', view.play.title);
    // 部分用户更新时仍打开着只有文本按钮的旧页面。
    if (!view.play.firstElementChild) view.play.textContent = active ? '⏸' : '▶';
  }
  syncSpectrum();
}

function updateTrackName() {
  for (const view of playerViews) {
    view.name.textContent = selectedTrack?.name || '上次播放的曲目';
    view.name.title = view.name.textContent;
  }
  const file = selectedTrack && !selectedTrack.isDefault;
  const source = document.getElementById('bgmFileSource');
  document.querySelector('#bgmModal .bgm-quality').hidden = !!file;
  source.hidden = !file;
  source.textContent = file ? trackSourceLabel(selectedTrack) + ' · 原文件' : '';
}

function trackSourceLabel(track) {
  return track.isDefault ? '内置' : String(track.id).startsWith('local_') ? '本地' : '云端';
}

function selectTrack(track, index) {
  selectedTrack = track;
  currentTrackIdx = index;
  savedTrackId = String(track.id);
  safeSetItem('bgmTrackId', savedTrackId);
  safeSetItem('bgmTrackIdx', index);
  updateTrackName();
  document.querySelectorAll('#bgmPlaylist [data-track-index]').forEach(function(item) {
    var current = item.dataset.trackId === savedTrackId;
    item.classList.toggle('current', current);
    item.querySelector('.track-name').setAttribute('aria-current', String(current));
  });
}

// 首次点播时壁纸可能还没载完。只看本站确实走过网络的请求，忽略缓存和外站延迟。
function slowConnection() {
  var connection = navigator.connection;
  if (connection?.saveData || /2g|3g/.test(connection?.effectiveType)) return true;
  const navigation = performance.getEntriesByType('navigation')[0];
  if (navigation?.transferSize > 0 && navigation.responseStart - navigation.startTime > 2200) return true;
  const base = new URL('./', document.baseURI).href;
  let slowScripts = 0;
  for (const entry of performance.getEntriesByType('resource')) {
    if (!entry.name.startsWith(base) || !(entry.transferSize > 0 && entry.encodedBodySize > 0)) continue;
    if (entry.name.startsWith(base + 'static/wallpapers/') &&
        entry.duration > 3000 && entry.encodedBodySize / entry.duration < 48) return true;
    if (entry.name.startsWith(base + 'js/') && entry.duration > 1500 && ++slowScripts >= 2) return true;
  }
  return false;
}

function trackSource(track) {
  var source = new URL(track.url, document.baseURI).href;
  if (!track.isDefault || musicQuality === 'original') return source;
  var lite = source.replace('/static/bgm/', '/static/bgm/lite/').replace(/\.mp3$/, '.m4a');
  var stream = source.replace('/static/bgm/', '/static/bgm/stream/');
  if (supportsLite && (musicQuality === 'lite' || (musicQuality === 'auto' && preferLite)) &&
      !unavailableStreams.has(lite)) return lite;
  return unavailableStreams.has(stream) ? source : stream;
}

function updateAutoQuality() {
  var option = document.querySelector('#bgmQuality option[value="auto"]');
  if (!option) return;
  if (musicQuality !== 'auto' || !selectedTrack?.isDefault || !bgmAudio.src) {
    option.textContent = '自动音质';
    return;
  }
  var rate = bgmAudio.src.includes('/bgm/lite/') ? 64 : bgmAudio.src.includes('/bgm/stream/') ? 128 : 320;
  option.textContent = '自动 · ' + rate + ' kbps';
}

function loadTrack(src, position) {
  clearTimeout(bufferingTimer);
  // 用户已点播，允许浏览器在暂停和缓冲时继续准备后续音频。
  bgmAudio.preload = 'auto';
  bgmAudio.src = src;
  updateAutoQuality();
  bgmAudio.load();
  if (position > 0) bgmAudio.currentTime = position;
}

// 默认曲目切换音质时沿用播放位置，不影响上传的曲目。
function changeQuality(value) {
  clearTimeout(bufferingTimer);
  musicQuality = value;
  safeSetItem('bgmQuality', value);
  if (value === 'auto') preferLite = slowConnection();
  updateAutoQuality();
  if (!selectedTrack?.isDefault || !bgmAudio.src) return;
  var src = trackSource(selectedTrack);
  if (src === bgmAudio.src) return;
  var resume = !bgmAudio.paused;
  ++playGeneration;
  loadTrack(src, bgmAudio.currentTime);
  if (resume) playCurrentTrack(true);
}

// 由播放、切歌、切换音质或自然播完触发。
// 默认曲目和已经展示的列表在本次用户手势内同步调用 play()，不等待网络。
async function playCurrentTrack(explicitIndex = false) {
  var generation = ++playGeneration;
  restoringTrack = false;
  var tracks = playlistTracks;
  var index = currentTrackIdx;
  // 本地列表可能先于云端到达。未主动点选前，下标相同也不能代替上次的歌曲。
  var restore = !explicitIndex && !selectedTrack;
  if (!tracks[index] || restore) {
    restoringTrack = true;
    syncPlayback('loading');
    var restoreId = restore && savedTrackId;
    tracks = restoreId && restoreId.startsWith('local_')
      ? defaultTracks.concat(await localTrackCache.get())
      : await getAllTracks();
    if (generation !== playGeneration) return;
    restoringTrack = false;
    // 若本地读取期间完整列表已到达，优先沿用完整顺序。
    if (playlistReady) tracks = playlistTracks;
    else playlistTracks = tracks;
    if (restoreId) index = tracks.findIndex(t => String(t.id) === restoreId);
    if (!tracks[index]) {
      index = 0;
      showToast('上次的曲目暂不可用，已切换至第一首', 'warn');
    }
  }
  var track = tracks[index];
  // 同一首暂停后继续时，不因网速变化重置进度或丢掉已有缓存。
  if (musicQuality === 'auto' && track.isDefault && (!bgmAudio.src || selectedTrack !== track)) {
    preferLite = preferLite || slowConnection();
  }
  selectTrack(track, index);
  var src = trackSource(track);
  if (bgmAudio.src !== src || bgmAudio.error) {
    loadTrack(src, bgmAudio.src === src ? bgmAudio.currentTime : 0);
  }
  prepareSpectrum();
  try {
    await bgmAudio.play();
  } catch (error) {
    if (generation !== playGeneration || error.name === 'AbortError') return;
    // 缺失或无法解码时逐级回退，临时断网不把轻量文件永久标为不可用。
    if (track.isDefault && /\/static\/bgm\/(?:lite|stream)\//.test(src) &&
        [3, 4].includes(bgmAudio.error?.code)) {
      unavailableStreams.add(src);
      loadTrack(trackSource(track), bgmAudio.currentTime);
      return playCurrentTrack(true);
    }
    syncPlayback('error');
    showToast(error.name === 'NotAllowedError' ? '请再次点击播放' : '当前曲目无法播放，请重试或切换曲目', 'warn');
    return;
  }
  if (generation === playGeneration) syncPlayback();
}

function stepTrack(delta) {
  // 按当前可用的歌单即时循环，保留浏览器的播放手势。迟到的曲目只补入列表。
  var count = playlistTracks.length;
  var index = playlistTracks[currentTrackIdx] ? currentTrackIdx : 0;
  return bgmPlayIdx((index + delta + count) % count);
}

function playNextTrack() { return stepTrack(1); }
function playPrevTrack() { return stepTrack(-1); }

function bgmPlayIdx(i) {
  currentTrackIdx = i;
  return playCurrentTrack(true);
}

// =========================================================================
// 上传 / 添加曲目
// =========================================================================

/**
 * handleBGMFiles —— 处理用户上传或拖放的音频文件。
 *
 * 【它做什么】
 *   接收 FileList，过滤出音频文件，然后根据登录状态选择上传目标：
 *     - 已登录 → Supabase user_files（published=true，直接可见）
 *     - 有 sb 但未登录 → Supabase user_files（published=false，需管理员审核）
 *     - 无 sb → IndexedDB 本地存储
 *   上传完成后刷新缓存、重渲染播放列表。保留当前播放或暂停状态。
 *
 * 【数据流向】
 *   FileList → 过滤音频 → (Supabase Storage + user_files 表) 或 (IndexedDB PersonalSiteDB.tracks)
 *   → invalidateTrackCache() → renderBGMPlaylist() → playCurrentTrack()
 *
 * 【输入】
 *   fileList — FileList 对象（来自 input[type=file] 或拖放事件的 e.dataTransfer.files）
 *
 * 【输出】
 *   Promise<void>
 *
 * 【调用者】
 *   bgmDropZone 的 click（触发文件选择器）和 drop（拖放）事件处理器。
 *
 * 【副作用】
 *   - 上传到 Supabase Storage + 写入 user_files 表
 *   - 或写入 IndexedDB
 *   - 显示 loading / toast 提示
 *   - 刷新曲目缓存和播放列表
 *   - 自动播放新上传的最后一首
 */
async function _uploadBGM(file, path, metadata) {
  await sbUpload('bgm', file, path);
  try {
    var result = await sb.from('user_files').insert(metadata);
    if (!result || result.error) throw (result && result.error) || new Error('曲目记录写入失败');
  } catch (error) {
    try { await sbDelete('bgm', path); }
    catch (cleanupError) {
      console.warn('[bgm] 上传回滚失败:', cleanupError);
      throw new Error((error.message || '曲目记录写入失败') + '；云端文件清理失败，请联系管理员');
    }
    throw error;
  }
}

async function handleBGMFiles(fileList) {
  var audioFiles = [];
  for (var i = 0; i < fileList.length; i++) {
    var f = fileList[i];
    if (f.type.startsWith('audio/') || f.name.match(/\.(mp3|wav|ogg|flac|m4a|aac)$/i)) {
      audioFiles.push(f);
    }
  }
  if (audioFiles.length === 0) return;

  var user = null;
  if (sb && window._isLoggedIn) {
    user = await getCachedUser();
  }

  var uploaded = 0;
  var availableAdded = 0;

  if (user) {
    showLoading('上传到云端...');
    try {
      for (var j = 0; j < audioFiles.length; j++) {
        var cf = audioFiles[j];
        var path = sbStoragePath(user.id, 'bgm', cf.name);
        await _uploadBGM(cf, path, {
          user_id: user.id, category: 'bgm', published: true,
          name: cf.name, size: cf.size, mime_type: cf.type, storage_path: path,
        });
        uploaded++;
        availableAdded++;
      }
      showToast('已上传 ' + uploaded + ' 首到云端', 'success');
    } catch (e) {
      showToast(tSync('bpm.uploadFailed') + (e.message || ''), 'error');
      availableAdded += await _saveToLocalDB(audioFiles.slice(uploaded));
    } finally { hideLoading(); }
  } else if (sb) {
    showLoading('上传到云端...');
    try {
      for (var k = 0; k < audioFiles.length; k++) {
        var gf = audioFiles[k];
        var gpath = 'guest/' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8) + '_' + gf.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        await _uploadBGM(gf, gpath, {
          category: 'bgm', published: false,
          name: gf.name, size: gf.size, mime_type: gf.type, storage_path: gpath,
        });
        uploaded++;
      }
      showToast('已上传 ' + uploaded + ' 首，等待管理员审核通过后可见', 'success');
    } catch (e) {
      showToast(tSync('bpm.uploadFailed') + (e.message || ''), 'warn');
      availableAdded += await _saveToLocalDB(audioFiles.slice(uploaded));
    } finally { hideLoading(); }
  } else {
    availableAdded += await _saveToLocalDB(audioFiles);
  }

  if (availableAdded === 0) return;
  invalidateTrackCache();
  await renderBGMPlaylist();
}

/**
 * _saveToLocalDB —— 将音频文件保存到 IndexedDB。
 *
 * 【它做什么】
 *   将 File 对象读取为 ArrayBuffer，存入 IndexedDB PersonalSiteDB.tracks store。
 *
 * 【数据流向】
 *   File[] → File.arrayBuffer() → IndexedDB PersonalSiteDB.tracks
 *
 * 【输入】
 *   audioFiles — File 对象数组
 *
 * 【输出】
 *   Promise<void>
 *
 * 【调用者】
 *   handleBGMFiles()（云端上传失败或用户未登录时的 fallback）。
 *
 * 【副作用】
 *   - 显示 loading / toast
 *   - 写入 IndexedDB
 */
async function _saveToLocalDB(audioFiles) {
  if (audioFiles.length === 0) return 0;
  showLoading('保存到本地...');
  try {
    var entries = [];
    for (var k = 0; k < audioFiles.length; k++) {
      var af = audioFiles[k];
      var buf = await af.arrayBuffer();
      entries.push({ name: af.name, data: buf, size: af.size, type: af.type, addedAt: Date.now() });
    }
    await saveToLocalDB('tracks', entries);
    showToast(tSync('bpm.savedLocal'), 'success');
    return entries.length;
  } catch (e) {
    showToast('保存失败: ' + e.message, 'error');
    return 0;
  } finally {
    hideLoading();
  }
}

// =========================================================================
// 播放列表 & 删除
// =========================================================================

/**
 * renderBGMPlaylist —— 重新渲染 BGM 播放列表。
 *
 * 【它做什么】
 *   获取所有曲目，用 <li> 渲染到 #bgmPlaylist 容器。
 *   当前播放的曲目添加 .current 类高亮。
 *   非默认曲目显示删除按钮（✕）。
 *
 * 【输入】
 *   无。依赖 getAllTracks() 和闭包 currentTrackIdx。
 *
 * 【输出】
 *   Promise<void>
 *
 * 【调用者】
 *   playCurrentTrack()、handleBGMFiles()、deleteBGMById()、
 *   bgmPlaylistBtn/btnBgm 点击（打开 BGM Modal）。
 *   也通过 window.renderBGMPlaylist 暴露给外部。
 *
 * 【副作用】
 *   修改 #bgmPlaylist 的 innerHTML。
 */
function drawPlaylist(tracks) {
  var list = document.getElementById('bgmPlaylist');
  var count = document.getElementById('bgmCount');
  if (count) count.textContent = String(tracks.length);
  var focused = list.contains(document.activeElement) ? document.activeElement : null;
  var focusedRow = focused?.closest('[data-track-index]');
  list.innerHTML = tracks.map(function(t, i) {
    var current = t.id === selectedTrack?.id;
    var source = trackSourceLabel(t);
    var delBtn = !t.isDefault ? '<button type="button" class="track-del" aria-label="删除 ' + escHtml(t.name) +
      '" data-delete-id="' + escHtml(String(t.id)) + '">✕</button>' : '';
    return '<li class="' + (current ? 'current' : '') + '" data-track-index="' + i +
      '" data-track-id="' + escHtml(String(t.id)) + '">' +
      '<span aria-hidden="true" class="track-index">' + String(i + 1).padStart(2, '0') + '</span>' +
      '<button type="button" class="track-name" aria-current="' + current + '" title="' +
      escHtml(t.name) + '">' + escHtml(t.name) + '</button>' +
      '<span class="track-source">' + source + '</span>' + delBtn + '</li>';
  }).join('');
  if (focusedRow) {
    // 云端曲目插到本地曲目前方时，键盘焦点仍跟随原曲。
    var position = tracks.findIndex(t => String(t.id) === focusedRow.dataset.trackId);
    var index = position >= 0 ? position : Math.min(Number(focusedRow.dataset.trackIndex), tracks.length - 1);
    var button = position >= 0 && focused.matches('.track-del') ? '.track-del' : '.track-name';
    list.children[index]?.querySelector(button)?.focus({ preventScroll: true });
  }
}

function applyPlaylist(tracks, complete) {
  var index = savedTrackId ? tracks.findIndex(t => String(t.id) === savedTrackId) : currentTrackIdx;
  playlistTracks = tracks;
  // 旧版本只保存下标，须等所有曲目到达再恢复。
  if (tracks[index] && (complete || savedTrackId)) selectTrack(tracks[index], index);
}

async function preparePlaylist(display) {
  var pending = getAllTracks();
  if (playlistTracks === defaultTracks) {
    var local = await localTrackCache.get();
    if (local.length && playlistTracks === defaultTracks && !playlistReady) {
      applyPlaylist(defaultTracks.concat(local), false);
      if (!document.getElementById('bgmModal').classList.contains('hidden')) drawPlaylist(playlistTracks);
    }
  }
  var tracks = await pending;
  applyPlaylist(tracks, true);
  playlistReady = true;
  if (display) {
    if (!selectedTrack) selectTrack(tracks[0], 0);
    drawPlaylist(tracks);
  }
}

function renderBGMPlaylist() {
  drawPlaylist(playlistTracks);
  return preparePlaylist(true);
}

var modalTrigger;
function openBGMModal(trigger) {
  modalTrigger = trigger || document.activeElement;
  document.getElementById('bgmModal').classList.remove('hidden');
  document.getElementById('btnBgmModalClose').focus({ preventScroll: true });
  renderBGMPlaylist();
}

function closeBGMModal() {
  document.getElementById('bgmModal').classList.add('hidden');
  if (modalTrigger?.isConnected) modalTrigger.focus({ preventScroll: true });
  modalTrigger = null;
}

/**
 * deleteBGMById —— 按 id 删除曲目（云端或本地）。
 *
 * 【它做什么】
 *   根据 id 类型判断是云端（number）还是本地（string），执行对应删除逻辑。
 *   删除后更新 currentTrackIdx（如果删的是当前曲目则切换到前一首）、
 *   刷新缓存、重渲染播放列表。
 *
 * 【数据流向】
 *   id 为 number → Supabase: 查 storage_path → sbDelete('bgm', path) → 删 user_files 行
 *   id 为 string → IndexedDB: _deleteLocalTrack(id)
 *   → invalidateTrackCache() → 调整 currentTrackIdx → renderBGMPlaylist()
 *
 * 【输入】
 *   id — 曲目标识（number=云端, string=本地）
 *
 * 【输出】
 *   Promise<void>
 *
 * 【调用者】
 *   播放列表中删除按钮的 click 事件委托。
 *   也通过 window.deleteBGMById 暴露（admin.js 可能调用）。
 *
 * 【为什么 require sb】
 *   删除操作需要 Supabase 客户端权限（删除 Storage 文件 + DB 行）。
 *   如果没有 sb 则不执行，避免无意义的错误。
 *
 * 【为什么删除后切换到前一首而不是下一首】
 *   用户体验：删除当前播放的曲目后，退到前一首比跳到下一首更符合
 *   "撤销" 的直觉（用户可能误删，前一首是刚听过的）。
 */
async function deleteBGMById(id) {
  if (!sb && typeof id === 'number') return;
  var tracks = await getAllTracks();
  var idx = tracks.findIndex(function(t) { return t.id === id; });
  if (idx < 0 || tracks[idx].isDefault) return;

  try {
    if (typeof id === 'number') {
      if (!await window._deleteUserFile(id)) {
        showToast('删除曲目失败，请稍后重试', 'error');
        return;
      }
    } else {
      await _deleteLocalTrack(id);
    }
  } catch (e) {
    showToast('删除曲目失败: ' + (e.message || ''), 'error');
    return;
  }

  invalidateTrackCache();
  if (selectedTrack?.id === id || (!selectedTrack && idx === currentTrackIdx)) {
    // 删除不触发自动播放。
    ++playGeneration;
    restoringTrack = false;
    bgmAudio.pause();
    bgmAudio.removeAttribute('src');
    bgmAudio.load();
    var previous = Math.max(0, idx - 1);
    selectTrack(tracks[previous], previous);
    updateAutoQuality();
    syncPlayback();
  }
  await renderBGMPlaylist();
}

// =========================================================================
// 事件绑定 —— bindBGMEvents
// =========================================================================

function togglePlayback() {
  if (!restoringTrack && (bgmAudio.paused || bgmAudio.error)) {
    playCurrentTrack();
  } else {
    ++playGeneration;
    restoringTrack = false;
    clearTimeout(bufferingTimer);
    bgmAudio.pause();
    syncPlayback();
  }
}

function syncVolume() {
  for (const view of playerViews) view.volume.value = Math.round(bgmAudio.volume * 100);
}

function durationSeconds() {
  // 未加载元数据或直播流没有可供跳转的总时长。
  return Number.isFinite(bgmAudio.duration) && bgmAudio.duration > 0 ? bgmAudio.duration : 0;
}

function formatTime(seconds) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
}

// 当前歌曲已经有足够余量时才为下一首准备 256 KiB，不抢首播和拖动的带宽。
function prepareNextSegment(position, ahead) {
  if (position < 5 || ahead < 24 || bgmAudio.paused || bgmAudio.seeking || bgmAudio.loop || bgmAudio.readyState < 3 ||
      !navigator.serviceWorker?.controller || navigator.connection?.saveData ||
      /2g|3g/.test(navigator.connection?.effectiveType) ||
      !/\b(?:Chrome|HeadlessChrome|Chromium)\//.test(navigator.userAgent)) return;
  const next = playlistTracks[(currentTrackIdx + 1) % playlistTracks.length];
  if (!next?.isDefault || next === selectedTrack || musicQuality === 'original') return;
  const src = trackSource(next);
  if (src === preparedNext || !/\/bgm\/(?:lite|stream)\//.test(src)) return;
  preparedNext = src;
  fetch(src, {
    headers: { Range: 'bytes=0-262143' }, priority: 'low', signal: AbortSignal.timeout?.(18000),
  }).then(response => response.status === 206 ? response.arrayBuffer() : response.body?.cancel())
    .catch(() => { /* 预取失败时仍可正常点播 */ });
}

function syncProgress() {
  var duration = durationSeconds();
  var position = duration ? Math.min(bgmAudio.currentTime, duration) : 0;
  var start = 0, end = 0;
  // 跳转后可能存在多个不连续的片段。只标记当前位置已缓冲的区间。
  var ranges = bgmAudio.buffered;
  for (var i = 0; duration && i < ranges.length; i++) {
    if (ranges.start(i) <= position && position <= ranges.end(i)) {
      start = ranges.start(i);
      end = Math.min(duration, ranges.end(i));
      break;
    }
  }
  prepareNextSegment(position, end - position);
  for (const view of playerViews) {
    var current = view.preview ?? position;
    var label = formatTime(current), total = formatTime(duration);
    if (view.time.textContent !== label) view.time.textContent = label;
    if (view.total.textContent !== total) view.total.textContent = total;
    view.bar.style.width = (duration ? current / duration * 100 : 0) + '%';
    if (view.buffer) {
      view.buffer.style.left = (duration ? start / duration * 100 : 0) + '%';
      view.buffer.style.width = (duration ? (end - start) / duration * 100 : 0) + '%';
    }
    view.seek.setAttribute('aria-disabled', String(!duration));
    view.seek.setAttribute('aria-valuemax', String(Math.floor(duration)));
    view.seek.setAttribute('aria-valuenow', String(Math.floor(current)));
    view.seek.setAttribute('aria-valuetext', label + ' / ' + total);
  }
}

function bindSeek(view) {
  var slider = view.seek;
  function preview(event) {
    var rect = slider.getBoundingClientRect();
    var ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    view.preview = ratio * durationSeconds();
    syncProgress();
  }
  // 拖动时预览时间，松开后再跳转，避免连续创建下载请求。
  slider.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || !durationSeconds()) return;
    slider.setPointerCapture(event.pointerId);
    preview(event);
  });
  slider.addEventListener('pointermove', event => {
    if (view.preview != null && slider.hasPointerCapture(event.pointerId)) preview(event);
  });
  slider.addEventListener('pointerup', event => {
    if (view.preview == null || !slider.hasPointerCapture(event.pointerId)) return;
    preview(event);
    bgmAudio.currentTime = view.preview;
    view.preview = null;
    syncProgress();
  });
  slider.addEventListener('lostpointercapture', () => {
    if (view.preview == null) return;
    view.preview = null;
    syncProgress();
  });
  slider.addEventListener('keydown', event => {
    var duration = durationSeconds(), current = bgmAudio.currentTime;
    if (!duration || event.ctrlKey || event.altKey || event.metaKey) return;
    var target = {
      ArrowLeft: current - 5, ArrowDown: current - 5, ArrowRight: current + 5, ArrowUp: current + 5,
      PageDown: current - duration / 10, PageUp: current + duration / 10, Home: 0, End: duration,
    }[event.key];
    if (!Number.isFinite(target)) return;
    event.preventDefault();
    bgmAudio.currentTime = Math.min(duration, Math.max(0, target));
    syncProgress();
  });
}

function bindPlayerView(prefix) {
  var get = suffix => document.getElementById(prefix + suffix);
  if (!get('Play')) return;
  var view = {
    root: prefix === 'bgm' ? get('Player') : get(''),
    play: get('Play'), volume: get('Volume'), status: get('Status'), name: get('TrackName'),
    time: get('CurrentTime'), total: get('Duration'), seek: get('ProgressWrap'),
    bar: get('ProgressBar'), buffer: get('BufferBar'),
  };
  playerViews.push(view);
  view.play.addEventListener('click', togglePlayback);
  get('Next').addEventListener('click', playNextTrack);
  get('Prev').addEventListener('click', playPrevTrack);
  view.volume.addEventListener('input', function() {
    bgmAudio.volume = this.value / 100;
    safeSetItem('bgmVolume', bgmAudio.volume);
    syncVolume();
  });
  bindSeek(view);
}

/**
 * bindBGMEvents —— 绑定所有 BGM 相关 DOM 事件。
 *
 * 【它做什么】
 *   一次性绑定以下事件：
 *     - 音量滑块 → bgmAudio.volume + localStorage 持久化
 *     - 播放/暂停按钮 → bgmAudio.play()/pause()
 *     - 上一首/下一首按钮 → playPrevTrack()/playNextTrack()
 *     - audio ended → 自动切下一首
 *     - audio timeupdate → 更新进度条 + 当前时间
 *     - audio loadedmetadata → 更新总时长
 *     - 进度条拖动或键盘操作 → seek
 *     - 播放列表 click 委托 → 切歌 / 删除
 *     - 打开/关闭 BGM Modal
 *     - 文件上传（拖放 + 点击选择）
 *     - 移动端展开按钮
 *
 * 【输入】
 *   无。依赖全局 DOM 元素（#bgmPlay, #bgmNext, #bgmModal 等）。
 *
 * 【输出】
 *   无。
 *
 * 【调用者】
 *   页面初始化时由 main.js 调用（通过 window.bindBGMEvents）。
 *
 * 【为什么一次性绑定而不是按需绑定】
 *   BGM 相关 DOM 在页面加载时即存在且不会动态重建（除播放列表内容外）。
 *   一次性绑定简化了生命周期管理，避免重复绑定的问题。
 *
 * 【为什么在移动端动态创建展开按钮】
 *   展开按钮和 BGM 播放器是紧耦合的，放在这里比放在 HTML 模板里更灵活——
 *   可以按需决定是否显示（比如 PC 端不需要）。
 */
function bindBGMEvents() {
  var quality = document.getElementById('bgmQuality');
  if (quality) {
    if (!supportsLite) {
      quality.querySelector('option[value="lite"]')?.remove();
      if (musicQuality === 'lite') musicQuality = 'auto';
    }
    quality.value = musicQuality;
    quality.addEventListener('change', function() { changeQuality(this.value); });
  }
  bindPlayerView('bgm');
  bindPlayerView('bgmModal');
  var repeat = document.getElementById('bgmRepeat');
  if (repeat) {
    repeat.setAttribute('aria-pressed', String(bgmAudio.loop));
    repeat.addEventListener('click', () => {
      bgmAudio.loop = !bgmAudio.loop;
      repeat.setAttribute('aria-pressed', String(bgmAudio.loop));
      safeSetItem('bgmRepeat', bgmAudio.loop ? 'one' : 'all');
    });
  }

  updateTrackName();
  syncPlayback();
  syncVolume();
  syncProgress();
  bgmAudio.addEventListener('volumechange', syncVolume);
  bgmAudio.addEventListener('ended', playNextTrack);
  for (const event of ['pause', 'play', 'loadstart', 'canplay', 'error', 'seeked', 'emptied']) {
    bgmAudio.addEventListener(event, () => syncPlayback());
  }
  for (const event of ['timeupdate', 'durationchange', 'progress', 'loadedmetadata', 'seeked']) {
    bgmAudio.addEventListener(event, syncProgress);
  }
  bgmAudio.addEventListener('emptied', () => {
    for (const view of playerViews) view.preview = null;
    syncProgress();
  });
  document.addEventListener('visibilitychange', syncSpectrum);
  spectrumDisabled.addEventListener?.('change', syncSpectrum);

  bgmAudio.addEventListener('waiting', function() {
    if (bgmAudio.paused) return;
    syncPlayback(bgmAudio.currentTime ? 'buffering' : 'loading');
    // 跳过起播和拖动。播放中持续缺数据时，本次访问只自动降档一次。
    if (!supportsLite || musicQuality !== 'auto' || preferLite || !selectedTrack?.isDefault ||
        !bgmAudio.currentSrc.includes('/bgm/stream/') || bgmAudio.seeking || bgmAudio.currentTime < 0.5) return;
    clearTimeout(bufferingTimer);
    var generation = playGeneration;
    bufferingTimer = setTimeout(function() {
      if (generation !== playGeneration || bgmAudio.paused || bgmAudio.seeking ||
          bgmAudio.readyState >= 3 || musicQuality !== 'auto') return;
      preferLite = true;
      var src = trackSource(selectedTrack);
      if (src === bgmAudio.src) return;
      loadTrack(src, bgmAudio.currentTime);
      playCurrentTrack(true);
    }, 2400);
  });
  bgmAudio.addEventListener('playing', function() {
    clearTimeout(bufferingTimer);
    syncPlayback();
    // 首次出声后再准备列表，避免同首页和音频抢带宽。省流模式下由用户打开歌单。
    if (playlistReady || navigator.connection?.saveData) return;
    preparePlaylist(false);
  });
  bgmAudio.addEventListener('seeking', function() { clearTimeout(bufferingTimer); });
  // Playlist event delegation —— 播放列表内的点击统一在这里处理
  document.getElementById('bgmPlaylist').addEventListener('click', function(e) {
    var delBtn = e.target.closest('.track-del[data-delete-id]');
    if (delBtn) {
      e.stopPropagation();
      var $did0 = delBtn.getAttribute('data-delete-id');
      deleteBGMById(/^\d+$/.test($did0) ? parseInt($did0) : $did0);
      return;
    }
    var item = e.target.closest('li[data-track-index]');
    if (item) {
      bgmPlayIdx(parseInt(item.getAttribute('data-track-index')));
    }
  });

  ['bgmPlaylistBtn', 'btnBgm'].forEach(function(id) {
    document.getElementById(id).addEventListener('click', function() { openBGMModal(this); });
  });
  document.getElementById('bgmModal').addEventListener('click', function(e) {
    if (e.target === this) { e.stopPropagation(); closeBGMModal(); }
  });
  document.getElementById('btnBgmModalClose').addEventListener('click', closeBGMModal);
  document.getElementById('bgmModal').addEventListener('keydown', function(event) {
    if (event.key !== 'Tab') return;
    const controls = [...this.querySelectorAll('button, input, select, [tabindex]')].filter(control =>
      control.tabIndex >= 0 && !control.disabled && control.getClientRects().length);
    if (!controls.length) return;
    const first = controls[0], last = controls[controls.length - 1];
    if (document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  });

  // BGM drop zone —— 支持点击选择文件 + 拖放
  document.getElementById('bgmDropZone').addEventListener('click', function() {
    var input = document.createElement('input');
    input.type = 'file'; input.multiple = true;
    input.accept = 'audio/*,.mp3,.wav,.ogg,.flac,.m4a,.aac';
    input.onchange = function(e) { handleBGMFiles(e.target.files); };
    input.click();
  });
  document.getElementById('bgmDropZone').addEventListener('dragover', function(e) { e.preventDefault(); e.target.closest('.drop-zone').classList.add('drag-over'); });
  document.getElementById('bgmDropZone').addEventListener('dragleave', function(e) { e.target.closest('.drop-zone').classList.remove('drag-over'); });
  document.getElementById('bgmDropZone').addEventListener('drop', function(e) {
    e.preventDefault();
    e.target.closest('.drop-zone').classList.remove('drag-over');
    handleBGMFiles(e.dataTransfer.files);
  });

  // Mobile BGM expand toggle —— 小屏设备上折叠/展开播放器
  var expandBtn = document.createElement('button');
  expandBtn.className = 'bgm-expand-btn';
  expandBtn.id = 'bgmExpandBtn';
  expandBtn.title = '展开播放器';
  expandBtn.setAttribute('aria-label', expandBtn.title);
  expandBtn.setAttribute('aria-expanded', 'false');
  expandBtn.textContent = '…';
  expandBtn.addEventListener('click', function(e) {
    e.stopPropagation();
    var expanded = document.getElementById('bgmPlayer').classList.toggle('expanded');
    expandBtn.title = expanded ? '收起播放器' : '展开播放器';
    expandBtn.setAttribute('aria-label', expandBtn.title);
    expandBtn.setAttribute('aria-expanded', String(expanded));
  });
  document.getElementById('bgmPlayer').appendChild(expandBtn);
}

// =========================================================================
// 跨模块通信 —— 监听 admin 面板发出的缓存失效事件
// =========================================================================

/**
 * 监听 EventBus 的 'cache:invalidate:tracks' 事件。
 *
 * 【数据流向】
 *   admin.js（管理员操作）→ EventBus.emit('cache:invalidate:tracks')
 *   → invalidateTrackCache() → 下次 getAllTracks() 强制重新获取
 *
 * 【为什么用 EventBus 而不是直接调用】
 *   bgm.js 和 admin.js 是独立模块，不应该互相 import。
 *   EventBus 提供了解耦的发布/订阅机制，admin.js 不需要知道 bgm.js 的存在。
 */
if (typeof window.EventBus !== 'undefined') {
  window.EventBus.on('cache:invalidate:tracks', function() {
    invalidateTrackCache();
  });
}

// =========================================================================
// window exports —— 暴露给其他模块和页面脚本的 API
// =========================================================================

/**
 * 暴露 DEFAULT_BGMS 常量，供其他模块（如 main.js 初始化）读取默认曲目列表。
 * @type {typeof DEFAULT_BGMS}
 */
window.DEFAULT_BGMS = DEFAULT_BGMS;

/**
 * 暴露 getAllTracks，供 admin.js 等模块获取完整曲目列表。
 * @type {typeof getAllTracks}
 */
window.getAllTracks = getAllTracks;

/**
 * 暴露 playCurrentTrack，只供明确点播时使用。
 * @type {typeof playCurrentTrack}
 */
window.playCurrentTrack = playCurrentTrack;

/**
 * 暴露 renderBGMPlaylist，供 admin.js 在管理操作后刷新列表。
 * @type {typeof renderBGMPlaylist}
 */
window.renderBGMPlaylist = renderBGMPlaylist;

/**
 * 暴露 bindBGMEvents，供 main.js 在 DOM 就绪时调用。
 * @type {typeof bindBGMEvents}
 */
window.bindBGMEvents = bindBGMEvents;
window.openBGMModal = openBGMModal;
window.closeBGMModal = closeBGMModal;

/**
 * 暴露 deleteBGMById，供 admin.js 远程删除曲目。
 * @type {typeof deleteBGMById}
 */
window.deleteBGMById = deleteBGMById;

/**
 * 暴露 bgmPlayIdx，供外部直接跳转播放指定索引曲目。
 * @type {typeof bgmPlayIdx}
 */
window.bgmPlayIdx = bgmPlayIdx;

/**
 * 暴露缓存失效函数（以下划线前缀标记为"内部用"）。
 * @type {typeof invalidateTrackCache}
 */
window.invalidateTrackCache = invalidateTrackCache;

// 可变状态的 getter/setter —— 通过 Object.defineProperty 暴露

/**
 * currentTrackIdx 的 getter/setter。
 * 外部可以通过 window.currentTrackIdx 读取或设置当前曲目索引。
 * main.js 在页面恢复时会设置此值来恢复播放位置。
 */
Object.defineProperty(window, 'currentTrackIdx', {
  get: function() { return currentTrackIdx; },
  set: function(v) { currentTrackIdx = v; }
});

/**
 * bgmAudio 的只读 getter。
 * 外部可以读取 Audio 实例（如 main.js 检查播放状态），但不能替换。
 */
Object.defineProperty(window, 'bgmAudio', {
  get: function() { return bgmAudio; }
});

export { DEFAULT_BGMS, getAllTracks, playCurrentTrack, renderBGMPlaylist, handleBGMFiles, bindBGMEvents, deleteBGMById, bgmPlayIdx, invalidateTrackCache };


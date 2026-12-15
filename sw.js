/** 只缓存当前站点清单中的公开资源。构建时替换缓存版本及清单。 */
var CACHE_CORE = 'ps-core-v22';
var CACHE_MEDIA = 'ps-media-v16';

var ASSETS = [
  '/personal-site/',
  '/personal-site/index.html',
  '/personal-site/admin.html',
  '/personal-site/404.html',
  '/personal-site/reset-password.html',
  '/personal-site/feed.xml',
  '/personal-site/manifest.json',
  '/personal-site/css/variables.css',
  '/personal-site/css/layout.css',
  '/personal-site/css/components.css',
  '/personal-site/css/responsive.css',
  '/personal-site/css/visual-refresh.css',
  '/personal-site/css/library.css',
  '/personal-site/js/offline.js',
  '/personal-site/js/shared.js',
  '/personal-site/js/supabase.js',
  '/personal-site/js/marked.min.js',
  '/personal-site/js/admin.js',
  '/personal-site/js/sakura.js',
  '/personal-site/js/articles.js?v=20',
  '/personal-site/js/wallpaper.js',
  '/personal-site/js/bgm.js?v=20',
  '/personal-site/js/cloud.js',
  '/personal-site/js/settings.js',
  '/personal-site/js/nav.js',
  '/personal-site/js/main.js?v=20',
  '/personal-site/js/home.js',
  '/personal-site/js/comments.js',
  '/personal-site/js/i18n.js',
  '/personal-site/js/anime-news.js?v=20',
  '/personal-site/js/config.mjs',
  '/personal-site/js/event-bus.mjs',
  '/personal-site/js/cache.mjs',
  '/personal-site/js/supabase.mjs',
  '/personal-site/data/articles.json',
  '/personal-site/data/anime-news.json',
  '/personal-site/data/i18n/zh-CN.json',
  '/personal-site/static/images/default-avatar.webp',
  '/personal-site/static/images/reading.webp',
  '/personal-site/static/wallpapers/1.webp',
  '/personal-site/static/wallpapers/2.webp',
  '/personal-site/static/wallpapers/3.webp',
  '/personal-site/static/wallpapers/4.webp',
  '/personal-site/static/wallpapers/5.webp',
  '/personal-site/static/wallpapers/6.webp',
  '/personal-site/static/bgm/desir.mp3',
  '/personal-site/static/bgm/snow.mp3',
  '/personal-site/static/bgm/riya_one.mp3',
  '/personal-site/static/bgm/stream/desir.mp3',
  '/personal-site/static/bgm/stream/snow.mp3',
  '/personal-site/static/bgm/stream/riya_one.mp3',
  '/personal-site/static/bgm/lite/desir.m4a',
  '/personal-site/static/bgm/lite/snow.m4a',
  '/personal-site/static/bgm/lite/riya_one.m4a',
];

// /personal-site/ 部署和根目录预览共用这份清单。
function scopedAssetUrl(asset) {
  return new URL(asset.replace(/^\/personal-site\//, ''), self.registration.scope).href;
}

var publicUrls = new Set(ASSETS.map(scopedAssetUrl));
publicUrls.add(self.registration.scope); // 构建清单只包含文件，离线启动还需要首页目录。
var mediaPath = /\/static\/(?:bgm|wallpapers)\//;
var lazyPath = /\/(?:admin|reset-password|404)\.html$|\/js\/(?:admin|cloud|comments)\.js$/;

// Chromium 在部分网络下中断长音频响应后，下一首会长时间收不到数据。
// 分段约含 13–32 秒音乐，留出下一次网络往返的时间。拖动仍由播放器决定起点。
function audioRequest(request) {
  if (request.destination !== 'audio' || !/\/static\/bgm\/(?:(?:stream\/)?[^/]+\.mp3|lite\/[^/]+\.m4a)$/.test(request.url) ||
      !/\b(?:Chrome|HeadlessChrome|Chromium)\//.test(self.navigator?.userAgent || '')) return request;
  var range = /^bytes=(\d+)-$/i.exec(request.headers.get('range'));
  if (!range) return request;
  var bytes = /\/bgm\/(?:lite|stream)\//.test(request.url) ? 256 * 1024 : 512 * 1024;
  var end = Number(range[1]) + bytes - 1;
  if (!Number.isSafeInteger(end)) return request;
  var headers = new Headers(request.headers);
  headers.set('range', 'bytes=' + range[1] + '-' + end);
  return new Request(request, { headers: headers });
}

// 每个完整下载的分段单独保存。拖动产生的任意偏移不写入，避免同一首歌反复占用空间。
function audioPart(request, outgoing) {
  // 歌曲播放稳定后，播放器只预取下一首的首段，和实际播放复用同一缓存键。
  var preview = request.destination === '' && request.headers.get('range') === 'bytes=0-262143' &&
    /\/static\/bgm\/(?:stream\/[^/]+\.mp3|lite\/[^/]+\.m4a)$/.test(request.url);
  if ((!preview && outgoing === request) || request.cache === 'reload' || request.cache === 'no-cache') return null;
  var range = /^bytes=(\d+)-(\d+)$/.exec(outgoing.headers.get('range'));
  if (!range) return null;
  var start = Number(range[1]), end = Number(range[2]);
  if (start % (end - start + 1) !== 0) return null;
  return { key: request.url + '?audio-part=' + start + '-' + end, start, end };
}

function validPart(response, part, request) {
  var range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range'));
  var tag = request.headers.get('if-range');
  return range && Number(range[1]) === part.start && Number(range[2]) >= part.start &&
    Number(range[2]) === Math.min(part.end, Number(range[3]) - 1) &&
    Number(response.headers.get('content-length')) === Number(range[2]) - part.start + 1 &&
    !response.headers.has('content-encoding') &&
    (!tag || tag === response.headers.get('etag') || tag === response.headers.get('last-modified'));
}

async function savePart(cache, part, response) {
  // Cache API 不接受 206。只将长度验证过的内容作为独立资源存入专用键。
  var data = await response.arrayBuffer();
  if (data.byteLength !== Number(response.headers.get('content-length'))) return;
  var headers = new Headers(response.headers);
  headers.delete('vary');
  await cache.put(part.key, new Response(data, { headers: headers }));
}

// 仅在等待音频分段的响应头时计时。收到响应即撤销计时器，慢速下载不会被截断。
async function fetchSegment(request) {
  if (!AbortSignal.any) return fetch(request);
  const controller = new AbortController();
  const signal = AbortSignal.any([request.signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    return await fetch(request, { signal });
  } catch (error) {
    if (!controller.signal.aborted || request.signal.aborted) throw error;
    return fetch(request, { cache: 'reload' });
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('install', function(event) {
  event.waitUntil((async function() {
    var cache = await caches.open(CACHE_CORE);
    // 单个资源缺失时其余文件仍可离线使用，避免 addAll 失败后整批重复请求。
    var core = Array.from(publicUrls).filter(url => !mediaPath.test(url) && !lazyPath.test(url));
    await Promise.all(core.map(url => cache.add(url).catch(() => console.warn('[sw] skip', url))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', function(event) {
  event.waitUntil((async function() {
    var names = await caches.keys();
    await Promise.all(names.filter(name =>
      /^(?:ps-core-|ps-media-)/.test(name) && name !== CACHE_CORE && name !== CACHE_MEDIA
    ).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

// 预取到一半就切歌时，先等同一首的首段写入，再按正常流程读缓存、校验或重试。
const pendingPreviews = new Map();
self.addEventListener('fetch', function(event) {
  var request = event.request;
  // 仅对首页的已知路由共用页面缓存，带登录参数或其他片段的 URL 不进入缓存。
  var resource = request.url;
  if (/#(?:home|articles|article\/\d+|news|comments|settings|cloud|submit|admin|auth)$/.test(resource)) {
    var page = resource.slice(0, resource.lastIndexOf('#'));
    if (page === self.registration.scope || page === scopedAssetUrl('index.html')) resource = page;
  }
  if (request.method !== 'GET' || !publicUrls.has(resource) ||
      request.headers?.has('authorization') || request.cache === 'no-store') return;

  var media = mediaPath.test(request.url);
  var outgoing = audioRequest(request);
  var part = audioPart(request, outgoing);
  const pending = part && pendingPreviews.get(part.key);
  var cache = caches.open(media ? CACHE_MEDIA : CACHE_CORE).catch(() => null);
  var cached = cache.then(async store => {
    if (pending) {
      // 低优先级预取失去响应时，最多等待 8 秒再交给正常点播请求。
      let timer;
      const limit = new Promise(resolve => { timer = setTimeout(resolve, 8000); });
      await Promise.race([pending, limit]);
      clearTimeout(timer);
    }
    var hit = await store?.match(part ? part.key : request);
    if (!part || !hit) return hit;
    if (validPart(hit, part, request)) return new Response(hit.body, { status: 206, headers: hit.headers });
  }).catch(() => null);
  // 内置壁纸随媒体缓存版本更新。命中时不再与音乐争用网络。
  var wallpaper = request.url.includes('/static/wallpapers/') &&
    !request.headers.has('range') && request.cache !== 'reload' && request.cache !== 'no-cache';
  const download = () => outgoing !== request ? fetchSegment(outgoing) : fetch(outgoing);
  var fresh = (wallpaper || part ? cached.then(hit => hit ? null : download()) : download()).catch(() => null);
  // 后台写入由 waitUntil 保活，配额不足不影响本次请求。分段音频不能替换完整文件。
  const saved = fresh.then(response => {
    if (!response || response.redirected ||
        /\b(?:no-store|private)\b/i.test(response.headers.get('cache-control') || '')) return;
    if (part && response.status === 206 && validPart(response, part, request) &&
        !/\bno-cache\b/i.test(response.headers.get('cache-control') || '')) {
      var copyPart = response.clone();
      return cache.then(store => store && savePart(store, part, copyPart));
    }
    if (response.status !== 200) return;
    var copy = response.clone();
    return cache.then(store => store?.put(request, copy));
  }).catch(() => console.warn('[sw] cache update failed'));
  if (part && outgoing === request && !pending) {
    pendingPreviews.set(part.key, saved);
    saved.finally(() => pendingPreviews.delete(part.key));
  }
  event.waitUntil(saved);

  event.respondWith((async function() {
    // 页面、数据和音乐先取网络，脚本及样式优先返回缓存并后台更新。
    var networkFirst = (media && !wallpaper && !part) || resource === self.registration.scope ||
      /\.(?:html|json|xml)$/.test(resource) || request.cache === 'reload';
    if (!networkFirst) {
      var hit = await cached;
      if (hit) return hit;
    }
    var response = await fresh;
    if (response && response.status < 500) return response;
    // 手动刷新资讯时让调用者知道失败，避免把离线旧数据当成更新成功。
    if (!(request.cache === 'reload' && resource.endsWith('/data/anime-news.json'))) {
      var fallback = await cached;
      if (fallback) return fallback;
    }
    return response || new Response('Offline', { status: 503 });
  })());
});

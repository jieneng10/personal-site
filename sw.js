/** 只缓存当前站点清单中的公开资源。构建时替换缓存版本及清单。 */
var CACHE_CORE = 'ps-core-v18';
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
  '/personal-site/js/shared.js',
  '/personal-site/js/supabase.js',
  '/personal-site/js/marked.min.js',
  '/personal-site/js/admin.js',
  '/personal-site/js/sakura.js',
  '/personal-site/js/articles.js',
  '/personal-site/js/wallpaper.js',
  '/personal-site/js/bgm.js',
  '/personal-site/js/cloud.js',
  '/personal-site/js/settings.js',
  '/personal-site/js/nav.js',
  '/personal-site/js/main.js',
  '/personal-site/js/home.js',
  '/personal-site/js/comments.js',
  '/personal-site/js/i18n.js',
  '/personal-site/js/anime-news.js',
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

self.addEventListener('fetch', function(event) {
  var request = event.request;
  // 严格匹配完整 URL，跳过带查询参数的登录回调和其他同源应用。
  if (request.method !== 'GET' || !publicUrls.has(request.url) ||
      request.headers?.has('authorization') || request.cache === 'no-store') return;

  var media = mediaPath.test(request.url);
  var cache = caches.open(media ? CACHE_MEDIA : CACHE_CORE).catch(() => null);
  var cached = cache.then(store => store?.match(request)).catch(() => null);
  // 内置壁纸随媒体缓存版本更新。命中时不再与音乐争用网络。
  var wallpaper = request.url.includes('/static/wallpapers/') &&
    !request.headers.has('range') && request.cache !== 'reload' && request.cache !== 'no-cache';
  var fresh = (wallpaper ? cached.then(hit => hit ? null : fetch(request)) :
    fetch(audioRequest(request))).catch(() => null);
  // 后台写入由 waitUntil 保活，配额不足不影响本次请求。分段音频不能替换完整文件。
  event.waitUntil(fresh.then(response => {
    if (response?.status !== 200 || response.redirected ||
        /\b(?:no-store|private)\b/i.test(response.headers.get('cache-control') || '')) return;
    var copy = response.clone();
    return cache.then(store => store?.put(request, copy));
  }).catch(() => console.warn('[sw] cache update failed')));

  event.respondWith((async function() {
    // 页面、数据和音乐先取网络，脚本及样式优先返回缓存并后台更新。
    var networkFirst = (media && !wallpaper) || request.url === self.registration.scope ||
      /\.(?:html|json|xml)$/.test(request.url) || request.cache === 'reload';
    if (!networkFirst) {
      var hit = await cached;
      if (hit) return hit;
    }
    var response = await fresh;
    if (response && response.status < 500) return response;
    // 手动刷新资讯时让调用者知道失败，避免把离线旧数据当成更新成功。
    if (!(request.cache === 'reload' && request.url.endsWith('/data/anime-news.json'))) {
      var fallback = await cached;
      if (fallback) return fallback;
    }
    return response || new Response('Offline', { status: 503 });
  })());
});

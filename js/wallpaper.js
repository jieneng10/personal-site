/**
 * wallpaper.js — 壁纸与头像管理系统
 *
 * 【这是什么】
 *   本站壁纸功能的全栈前端模块。管理壁纸的获取、切换、上传、删除，以及用户头像的
 *   加载与上传。支持三种数据源（内置默认 → Supabase 云端 → IndexedDB 本地），
 *   包含桌面端交叉淡入淡出动画、移动端滑动手势切换、拖拽上传等交互。
 *
 * 【数据流向（壁纸）】
 *   数据获取:
 *     getAllWallpapers() → createCache 缓存层 → _fetchAllWallpapers()
 *       → DEFAULT_WALLPAPERS（内置 6 张）
 *       → Supabase user_files WHERE category='wallpaper'（云端）
 *       → IndexedDB wallpapers store（本地）
 *     → 合并返回 WallpaperItem[]
 *
 *   数据消费:
 *     applyWallpaper(idx)     → 读取 items[idx]，设置 body.style.backgroundImage
 *     renderWallpaperDots()   → 读取 items，渲染底部圆点选择器
 *     移动端滑动              → applyWallpaper()，同上
 *
 *   数据写入:
 *     addCustomWallpapers()   → 登录用户 → Supabase insert + storage upload
 *                            → 游客     → Supabase insert(published=false) 或 IndexedDB
 *     removeCustomWallpaper() → Supabase delete + storage delete 或 IndexedDB delete
 *
 *   缓存失效:
 *     上传/删除后调用 invalidateWallpaperCache() → 下次 getAllWallpapers() 强制重新拉取
 *
 * 【数据流向（头像）】
 *   applyAvatar() → Supabase avatars 表查询 → 设置 #avatarDisplay 背景图
 *   saveAvatar()  → Supabase storage upload + avatars 表 upsert → 重新 applyAvatar()
 *
 * 【依赖】
 *   - DOM: #bgLayer, #wallpaperPicker, #wallpaperInput, #wpUploadBtn,
 *          #avatarRing, #avatarDisplay, #avatarInput
 *   - window.sb          : Supabase 客户端（由 supabase.js 提供）
 *   - window.createCache : 缓存工厂函数（由 cache.js 提供）
 *   - window.EventBus    : 事件总线（由 event-bus.js 提供，可选）
 *   - 全局辅助函数: sbPublicUrl(), sbStoragePath(), sbUpload(), sbDelete(),
 *                  getCachedUser(), escHtml(), showLoading(), hideLoading(),
 *                  showToast(), saveToLocalDB(), window.safeSetItem()
 *
 * 【全局变量关系（window 导出）】
 *   - window.DEFAULT_WALLPAPERS     : 内置壁纸列表（供 admin.js 读取）
 *   - window.getAllWallpapers()     : 获取全部壁纸（被多个模块调用）
 *   - window.applyWallpaper()       : 切换壁纸（settings.js、事件绑定调用）
 *   - window.renderWallpaperDots()  : 渲染圆点选择器
 *   - window.triggerWallpaperUpload(): 触发文件选择对话框
 *   - window.addCustomWallpapers()  : 上传自定义壁纸
 *   - window.removeCustomWallpaper(): 删除壁纸
 *   - window.applyAvatar()          : 加载头像（登录后调用）
 *   - window.saveAvatar()           : 保存头像
 *   - window.bindWallpaperEvents()  : 绑定所有事件（main.js 初始化时调用）
 *   - window.invalidateWallpaperCache(): 供 admin.js 强制刷新缓存
 *   - window.currentWallpaper       : getter/setter — 当前壁纸索引
 */

// ==================== Wallpaper System ====================

import { sb, sbStoragePath, sbUpload, sbPublicUrl, sbDelete, saveToLocalDB, getCachedUser, showLoading, hideLoading, showToast, escHtml } from './supabase.mjs';
import { createCache } from './cache.mjs';
import { safeSetItem } from './config.mjs';

// ---------------------------------------------------------------
// 内置默认壁纸列表
// ---------------------------------------------------------------

/**
 * 内置的 6 张默认壁纸。
 *
 * 【为什么是 6 张】
 *   提供基本选择多样性而不冗余。用户在未上传自定义壁纸或离线时也有可用壁纸。
 *   这些文件放在 static/wallpapers/ 目录，构建时直接复制到站点根目录。
 */
/** @type {{ name: string, path: string }[]} */
var DEFAULT_WALLPAPERS = [
  { name: '壁纸 1', path: 'static/wallpapers/1.webp' },
  { name: '壁纸 2', path: 'static/wallpapers/2.webp' },
  { name: '壁纸 3', path: 'static/wallpapers/3.webp' },
  { name: '壁纸 4', path: 'static/wallpapers/4.webp' },
  { name: '壁纸 5', path: 'static/wallpapers/5.webp' },
  { name: '壁纸 6', path: 'static/wallpapers/6.webp' },
];

// ---------------------------------------------------------------
// 模块级状态变量
// ---------------------------------------------------------------

/**
 * 当前壁纸在合并列表中的索引。
 * 初始化时从 localStorage 读取键 wallpaperIdx，默认值为 0（第 1 张壁纸）。
 *
 * 第 1 张壁纸没有自带游戏对话框，适合作为新版阅读界面的背景。
 */
var currentWallpaper = Number(localStorage.getItem('wallpaperIdx'));
if (!Number.isSafeInteger(currentWallpaper) || currentWallpaper < 0) currentWallpaper = 0;
var defaultItems = DEFAULT_WALLPAPERS.map(function(d, i) {
  return { id: 'default_' + i, name: d.name, value: 'url(' + d.path + ')', isDefault: true };
});
var visibleWallpapers = defaultItems;
var displayedWallpaper = defaultItems[currentWallpaper] || defaultItems[0];
var localWallpaperUrls = new Map();
var reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

/**
 * applyWallpaper 的竞态守卫计数器。
 * 每次调用 applyWallpaper 时自增，异步操作完成后检查 gen 是否仍匹配。
 * 不匹配说明有新的 applyWallpaper 调用覆盖了本次操作，应放弃副作用。
 *
 * 【为什么需要竞态守卫】
 *   壁纸切换涉及图片下载和解码，是多个异步步骤。
 *   用户快速连续切换时，旧壁纸的 Image.onload 可能在切换完成后才触发，
 *   导致背景图回退。gen 计数器确保只有最新一次调用的回调能生效。
 */
var _wallpaperGen = 0; // race-condition guard (applyWallpaper)

/**
 * renderWallpaperDots 的竞态守卫计数器。
 * 原理同 _wallpaperGen，防止快速切换壁纸时旧渲染覆盖新结果。
 */
var _wallpaperDotsGen = 0; // race-condition guard (renderWallpaperDots)

/**
 * 最后一次触摸手势的时间戳。
 *
 * 【为什么需要这个】
 *   移动端滑动切换壁纸后，浏览器会在 touchend 之后触发 click 事件。
 *   如果不加防护，click 事件可能再次触发 applyWallpaper，导致双重切换或
 *   切换到错误的壁纸。_wpLastTouchTime 记录 touchend 时刻，
 *   click 处理器发现 300ms 内刚处理过触摸则忽略。
 */
var _wpLastTouchTime = 0; // B-12: 防止 touchend → click 双重触发

// ---------------------------------------------------------------
// 数据获取层（由 createCache 包装为缓存版本）
// ---------------------------------------------------------------

/**
 * @typedef {object} WallpaperItem
 * @property {string|number} id       - 唯一标识（default_0~5 / Supabase row id / local_wp_xxx）
 * @property {string}        name     - 显示名称
 * @property {string}        value    - CSS `url(...)` 格式的图片地址（可直接用于 background）
 * @property {boolean}       [isDefault] - 是否为内置默认壁纸（默认壁纸不可删除）
 */

/**
 * 从所有数据源获取壁纸列表（未缓存版本）。
 *
 * 【数据来源优先级】
 *   1. DEFAULT_WALLPAPERS — 内置 6 张，始终可用
 *   2. Supabase user_files 表 — 云端壁纸（登录用户：published=true 的自己的；
 *      游客：所有 published=true 的公共壁纸。RLS 自动过滤）
 *   3. IndexedDB wallpapers store — 本地未迁移数据（旧版遗留或离线保存）
 *
 * 【返回】
 *   Promise<WallpaperItem[]> — 三源合并后的壁纸列表
 *
 * 【调用者】
 *   getAllWallpapers()（缓存层）→ 最终被 applyWallpaper / renderWallpaperDots / swipeTransition 消费
 *
 * 【为什么 Supabase 失败时静默跳过】
 *   云端不可用不应阻止用户使用默认壁纸和本地壁纸。
 *   降级策略：云失败 → 用默认 + 本地；本地失败 → 只用默认 + 云。
 */
async function _fetchAllWallpapers() {
  var local = _readLocalWallpapers().catch(() => []);
  var cloudItems = [];

  // 第 2 层：Supabase 云端壁纸
  // RLS（Row Level Security）自动按登录用户过滤：登录用户只能看到自己的 published 壁纸
  // 游客可以通过其他策略看到公共壁纸（由 Supabase 策略决定）
  if (sb) {
    try {
      var query = sb.from('user_files')
        .select('id,name,storage_path')
        .eq('category', 'wallpaper')
        .eq('published', true)
        .order('created_at');
      if (query.abortSignal && window.AbortSignal?.timeout) query = query.abortSignal(window.AbortSignal.timeout(5000));
      var result = await query;
      cloudItems = (result.data || []).map(function(c) {
        return {
          id: c.id,
          name: c.name,
          value: 'url(' + sbPublicUrl('wallpapers', c.storage_path) + ')',
        };
      });
    } catch (e) { /* cloud unavailable — skip */ }
  }

  // 三源合并，默认壁纸在前，云端其次，本地最后
  return defaultItems.concat(cloudItems, await local);
}

/**
 * 壁纸列表缓存实例（10 分钟 TTL）。
 *
 * 【为什么是 10 分钟】
 *   壁纸列表变化频率极低（用户主动上传/删除），10 分钟缓存可以避免
 *   每次渲染圆点选择器都走 Supabase 查询，同时保证用户上传后能较快看到结果。
 *   上传/删除操作后显式调用 invalidateWallpaperCache() 立即失效。
 */
/** 10-minute cache for wallpaper list */
var _wallpaperCache = createCache
  ? createCache(_fetchAllWallpapers, 600000)
  : null;

/**
 * 获取全部壁纸列表（带缓存）。
 *
 * 【输入】无
 * 【输出】Promise<WallpaperItem[]>
 *
 * 【调用者】
 *   - applyWallpaper() — 切换壁纸时读取
 *   - renderWallpaperDots() — 渲染圆点选择器
 *   - addCustomWallpapers() — 上传后刷新
 *   - removeCustomWallpaper() — 删除后刷新
 */
async function getAllWallpapers() {
  if (_wallpaperCache) return _wallpaperCache.get();
  // 降级：如果 createCache 不可用（cache.js 未加载），直接查询
  return _fetchAllWallpapers();
}

/**
 * 立即使壁纸列表缓存失效。
 * 下次调用 getAllWallpapers() 时将强制重新从数据源拉取。
 *
 * 【调用者】
 *   - addCustomWallpapers() — 上传新壁纸后
 *   - removeCustomWallpaper() — 删除壁纸后
 *   - admin.js 通过 window.invalidateWallpaperCache() — 管理员审核通过后
 *   - EventBus 'cache:invalidate:wallpaper' 事件 — 管理员从管理面板触发
 */
function invalidateWallpaperCache() {
  if (_wallpaperCache) _wallpaperCache.invalidate();
}

// ---------------------------------------------------------------
// IndexedDB 辅助函数（本地壁纸读写）
// ---------------------------------------------------------------

/**
 * 从 IndexedDB 读取所有本地壁纸。
 *
 * 【它做什么】
 *   打开 IndexedDB 数据库 → 读取 wallpapers object store 全部记录
 *   → 转换为 WallpaperItem[] 格式（将 Blob/ArrayBuffer 转换为 Object URL）。
 *
 * 【为什么需要 IndexedDB】
 *   支持未登录用户保存自定义壁纸。Supabase 需要登录，IndexedDB 提供离线/游客的
 *   本地持久化方案。登录后可通过迁移功能上传到云端。
 *
 * 【输入】无
 * 【输出】Promise<WallpaperItem[]>
 *
 * 【调用者】
 *   _fetchAllWallpapers() — 合并壁纸列表时
 */
async function _readLocalWallpapers() {
  // 打开数据库（DB_NAME 由 main.js 通过 window 注入，默认为 'PersonalSiteDB'）
  var db = await new Promise(function(res, rej) {
    var req = indexedDB.open(window.DB_NAME || 'PersonalSiteDB');
    req.onsuccess = function(e) { res(e.target.result); };
    req.onerror = function() { rej(req.error); };
  });
  // 如果数据库中没有 wallpapers store，返回空
  if (!db.objectStoreNames.contains('wallpapers')) { db.close(); return []; }
  // 读取全部记录
  var rows = await new Promise(function(res, rej) {
    try {
      var tx = db.transaction('wallpapers', 'readonly');
      var req = tx.objectStore('wallpapers').getAll();
      req.onsuccess = function() { res(req.result || []); };
      req.onerror = function() { rej(req.error); };
    } catch (e) { res([]); }
  });
  db.close();
  // 转换为 WallpaperItem 格式
  return rows.map(function(r) {
    var id = 'local_wp_' + (r.id || r.addedAt);
    var key = db.name + ':' + id;
    if (!r.dataUrl && r.data && !localWallpaperUrls.has(key)) {
      localWallpaperUrls.set(key, URL.createObjectURL(new Blob([r.data], { type: r.type || 'image/png' })));
    }
    var url = r.dataUrl || localWallpaperUrls.get(key) || '';
    return { id: id, name: r.name, value: 'url(' + url + ')', isDefault: false };
  });
}

/**
 * 从 IndexedDB 删除一张本地壁纸。
 *
 * 【输入】
 *   id — 壁纸的键（与 _readLocalWallpapers 生成的 id 对应）
 *
 * 【副作用】
 *   从 IndexedDB wallpapers store 中删除对应记录
 *
 * 【调用者】
 *   removeCustomWallpaper() — 当删除的是 local_wp_xxx 类型时
 */
async function _deleteLocalWallpaper(id) {
  var key = Number(String(id).replace(/^local_wp_/, ''));
  if (!Number.isSafeInteger(key) || key < 0) throw new Error('无效的本地壁纸编号');
  var db = await new Promise(function(res, rej) {
    var req = indexedDB.open(window.DB_NAME || 'PersonalSiteDB');
    req.onsuccess = function(e) { res(e.target.result); };
    req.onerror = function() { rej(req.error); };
  });
  if (!db.objectStoreNames.contains('wallpapers')) { db.close(); return; }
  var tx = db.transaction('wallpapers', 'readwrite');
  tx.objectStore('wallpapers').delete(key);
  await new Promise(function(res, rej) {
    tx.oncomplete = res; tx.onerror = function() { rej(tx.error); };
  });
  db.close();
  var urlKey = db.name + ':' + id;
  if (localWallpaperUrls.has(urlKey)) {
    URL.revokeObjectURL(localWallpaperUrls.get(urlKey));
    localWallpaperUrls.delete(urlKey);
  }
}

// 背景与手机首页缩略图共用当前壁纸。
function paintWallpaper(wp) {
  document.body.style.backgroundImage = wp.value;
  // 自定义属性中的相对 URL 在使用它的 CSS 文件目录下解析。
  var path = wp.value.slice(4, -1);
  document.documentElement.style.setProperty('--current-wallpaper', 'url("' + new URL(path, document.baseURI).href + '")');
  displayedWallpaper = wp;
}

// 只保留最近三张内置图的 Image，和正在准备的一张共享下载及解码。
var readyWallpapers = new Map();
var pendingWallpaper;
var nextWallpaperTimer;
var wallpaperFade;

function stopPreparing() {
  if (pendingWallpaper) pendingWallpaper.cancel();
}

function wallpaperPriority() {
  return window.bgmAudio?.paused === false ? 'auto' : 'high';
}

function prepareWallpaper(wp, lowPriority = false) {
  if (pendingWallpaper?.value === wp.value) {
    if (!lowPriority) {
      pendingWallpaper.lowPriority = false;
      pendingWallpaper.image.fetchPriority = wallpaperPriority();
    }
    return pendingWallpaper.ready;
  }
  stopPreparing();
  var cached = readyWallpapers.get(wp.value);
  if (cached) {
    readyWallpapers.delete(wp.value);
    readyWallpapers.set(wp.value, cached);
    return Promise.resolve(true);
  }
  var image = new Image();
  image.fetchPriority = lowPriority ? 'low' : wallpaperPriority();
  var resolve;
  var ready = new Promise(done => { resolve = done; });
  function finish(ok) {
    if (pendingWallpaper?.image !== image) return;
    pendingWallpaper = null;
    image.onload = image.onerror = null;
    if (ok && wp.isDefault) {
      readyWallpapers.set(wp.value, image);
      if (readyWallpapers.size > 3) readyWallpapers.delete(readyWallpapers.keys().next().value);
    }
    resolve(ok);
  }
  pendingWallpaper = {
    image, ready, value: wp.value, lowPriority,
    cancel() { finish(false); image.removeAttribute('src'); },
  };
  image.onerror = () => finish(false);
  image.onload = async () => {
    try { await image.decode?.(); } catch { /* 已加载的图片仍可用作 CSS 背景 */ }
    finish(image.naturalWidth > 0);
  };
  image.src = wp.value.slice(4, -1);
  return ready;
}

function canPreloadWallpaper() {
  var connection = navigator.connection;
  return !document.hidden && !connection?.saveData && !/2g|3g/.test(connection?.effectiveType) &&
    window.bgmAudio?.paused !== false;
}

function scheduleNextWallpaper() {
  clearTimeout(nextWallpaperTimer);
  if (!displayedWallpaper.isDefault) return;
  nextWallpaperTimer = setTimeout(() => {
    if (!canPreloadWallpaper() || pendingWallpaper) return;
    var next = defaultItems[(currentWallpaper + 1) % defaultItems.length];
    if (!readyWallpapers.has(next.value)) prepareWallpaper(next, true);
  }, 850);
}

// 新图解码后立即替换背景，旧图只在桌面端短暂淡出。
async function applyWallpaper(idx, instant) {
  var gen = ++_wallpaperGen;
  clearTimeout(nextWallpaperTimer);
  var items = visibleWallpapers;
  if (!items[idx]) {
    items = await getAllWallpapers();
    if (gen !== _wallpaperGen) return;
    visibleWallpapers = items;
    if (!items[idx]) idx = 0;
  }
  currentWallpaper = idx;
  var wp = items[idx];
  var layer = document.getElementById('bgLayer');
  var previous = displayedWallpaper;
  if (previous.value === wp.value) {
    stopPreparing();
  } else {
    var loaded = await prepareWallpaper(wp);
    if (gen !== _wallpaperGen) return;
    if (!loaded) {
      currentWallpaper = Math.max(0, items.findIndex(function(item) { return item.id === displayedWallpaper.id; }));
      if (items[currentWallpaper].id !== displayedWallpaper.id) paintWallpaper(items[currentWallpaper]);
      drawWallpaperDots(items);
      showToast('壁纸加载失败，已保留原背景', 'warn');
      return;
    }
  }
  wallpaperFade?.cancel();
  paintWallpaper(wp);
  if (!instant && !reducedMotion.matches && layer?.animate && window.innerWidth > 540 &&
      previous.value !== wp.value) {
    layer.style.backgroundImage = previous.value;
    wallpaperFade = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: 'ease-out' });
    wallpaperFade.onfinish = wallpaperFade.oncancel = function() {
      if (this !== wallpaperFade) return;
      layer.style.backgroundImage = '';
      wallpaperFade = null;
    };
  }
  safeSetItem('wallpaperIdx', currentWallpaper);
  drawWallpaperDots(visibleWallpapers);
  scheduleNextWallpaper();
}

var renderedItems;
function drawWallpaperDots(items) {
  var picker = document.getElementById('wallpaperPicker');
  if (items === renderedItems) {
    picker.querySelectorAll('.wp-dot').forEach(function(dot, i) {
      var active = i === currentWallpaper;
      dot.classList.toggle('active', active);
      dot.setAttribute('aria-pressed', String(active));
      dot.style.background = active ? items[i].value + ' center/cover' : '';
    });
    return;
  }
  renderedItems = items;
  var focusIdx = document.activeElement?.closest('.wp-dot')?.dataset.wpIdx;
  var uploadFocused = document.activeElement?.id === 'wpUploadBtn';
  picker.innerHTML = items.map(function(wp, i) {
    var delBtn = !wp.isDefault ? '<button type="button" class="delete-custom" aria-label="删除 ' + escHtml(wp.name) +
      '" data-remove-wp-id="' + escHtml(String(wp.id)) + '">✕</button>' : '';
    var active = i === currentWallpaper;
    return '<div class="wp-dot' + (active ? ' active' : '') + (!wp.isDefault ? ' custom' : '') + '"' +
      ' role="button" tabindex="0" aria-pressed="' + active + '" aria-label="' + escHtml(wp.name) + '"' +
      ' title="' + escHtml(wp.name) + '" data-wp-idx="' + i + '">' + delBtn + '</div>';
  }).join('') + '<button type="button" class="wp-upload-btn" id="wpUploadBtn" aria-label="上传自定义壁纸" title="上传自定义壁纸">+</button>';
  var active = picker.querySelector('.active');
  if (active) active.style.background = items[currentWallpaper].value + ' center/cover';
  if (uploadFocused) document.getElementById('wpUploadBtn').focus({ preventScroll: true });
  if (focusIdx != null) picker.children[Math.min(Number(focusIdx), items.length - 1)].focus({ preventScroll: true });
}

async function renderWallpaperDots() {
  var gen = ++_wallpaperDotsGen;
  var items = await getAllWallpapers();
  if (gen !== _wallpaperDotsGen) return;
  visibleWallpapers = items;
  drawWallpaperDots(items);
  // 自定义壁纸依赖异步列表。等待期间若用户已切换，则保留新选择。
  if (!_wallpaperGen && currentWallpaper >= defaultItems.length) {
    await applyWallpaper(items[currentWallpaper] ? currentWallpaper : 0, true);
  }
}

/**
 * 触发隐藏的 <input type="file"> 打开文件选择对话框。
 *
 * 【调用者】
 *   - #wpUploadBtn click 事件
 *   - 其他需要程序化触发上传的场景
 */
function triggerWallpaperUpload() {
  document.getElementById('wallpaperInput').click();
}

// =========================================================================
// Upload custom wallpapers
// =========================================================================

/**
 * 添加一张或多张自定义壁纸。
 *
 * 【它做什么】
 *   接收用户选择的图片文件（FileList），根据登录状态选择上传策略：
 *
 *   登录用户: Supabase storage 上传 + user_files 表插入 (published=true)
 *             → 立即可见
 *
 *   游客 + Supabase 可用: Supabase storage 上传 + user_files 表插入 (published=false)
 *                        → 等待管理员审核，审核通过后可见
 *                        → 若上传失败，未成功的文件保存到 IndexedDB
 *
 *   游客 + Supabase 不可用: 仅保存到 IndexedDB 本地
 *                          → 提示用户登录后可云端同步
 *
 * 【输入】
 *   fileList — 用户选择的文件列表（来自 <input type="file"> 或拖拽事件）
 *
 * 【副作用】
 *   - 上传文件到 Supabase Storage
 *   - 写入 Supabase user_files 表
 *   - 写入 IndexedDB wallpapers store
 *   - 使壁纸缓存失效
 *   - 自动切换到最新上传的壁纸
 *   - 显示 toast 提示
 *
 * 【调用者】
 *   - #wallpaperInput change 事件
 *   - 拖拽上传 drop 事件
 */
async function _uploadWallpaper(file, path, metadata) {
  await sbUpload('wallpapers', file, path);
  try {
    var result = await sb.from('user_files').insert(metadata);
    if (!result || result.error) throw (result && result.error) || new Error('壁纸记录写入失败');
  } catch (error) {
    try { await sbDelete('wallpapers', path); }
    catch (cleanupError) {
      console.warn('[wallpaper] 上传回滚失败:', cleanupError);
      throw new Error((error.message || '壁纸记录写入失败') + '；云端文件清理失败，请联系管理员');
    }
    throw error;
  }
}

async function addCustomWallpapers(fileList) {
  // 过滤：只接受 image/* 类型的文件
  var imgFiles = [];
  for (var i = 0; i < fileList.length; i++) {
    if (fileList[i].type.startsWith('image/')) imgFiles.push(fileList[i]);
  }
  if (imgFiles.length === 0) return;

  // 检查登录状态
  var user = null;
  if (sb && window._isLoggedIn) {
    user = await getCachedUser();
  }

  var uploaded = 0;
  var visibleAdded = 0;

  if (user) {
    // 策略 A：登录用户 → Supabase 直接发布
    showLoading('上传壁纸中...');
    try {
      for (var j = 0; j < imgFiles.length; j++) {
        var file = imgFiles[j];
        // 生成存储路径：{user_id}/wallpaper/{filename}
        var path = sbStoragePath(user.id, 'wallpaper', file.name);
        // 上传到 Supabase Storage bucket 'wallpapers'
        await _uploadWallpaper(file, path, {
          user_id: user.id, category: 'wallpaper', published: true,
          name: file.name, size: file.size, mime_type: file.type, storage_path: path,
        });
        uploaded++;
        visibleAdded++;
      }
      showToast('已上传 ' + uploaded + ' 张到云端', 'success');
    } catch (e) {
      showToast('云端上传失败: ' + (e.message || '请检查网络'), 'error');
      // 已上传的文件不再写入本地；只保存失败项及之后未处理的文件。
      visibleAdded += await _saveWallpapersToLocalDB(imgFiles.slice(uploaded));
    } finally { hideLoading(); }
  } else if (sb) {
    // 策略 B：游客 + Supabase 可用 → 上传到云端待审核，失败项存本地
    showLoading('上传壁纸中...');
    try {
      for (var k = 0; k < imgFiles.length; k++) {
        var gf = imgFiles[k];
        // 游客路径加入随机段，避免同一毫秒内同名文件互相冲突。
        var gpath = 'guest/' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8) + '_' + gf.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        await _uploadWallpaper(gf, gpath, {
          category: 'wallpaper', published: false,  // 游客上传默认待审核
          name: gf.name, size: gf.size, mime_type: gf.type, storage_path: gpath,
        });
        uploaded++;
      }
      showToast('已上传 ' + uploaded + ' 张，等待管理员审核通过后可见', 'success');
    } catch (e) {
      // 云端失败 → 降级到本地保存
      showToast('云端上传失败: ' + (e.message || '请检查网络'), 'warn');
      visibleAdded += await _saveWallpapersToLocalDB(imgFiles.slice(uploaded));
    } finally { hideLoading(); }
  } else {
    // 策略 C：完全离线 → 仅本地 IndexedDB
    visibleAdded += await _saveWallpapersToLocalDB(imgFiles);
  }

  // 如果成功上传/保存了至少一张，刷新并切换到最新壁纸
  if (visibleAdded > 0) {
    invalidateWallpaperCache();
    // B-6: 缓存失效后重新拉取，用最新数据算索引，避免旧 items.length
    var freshItems = await getAllWallpapers();
    visibleWallpapers = freshItems;
    await applyWallpaper(freshItems.length - 1);
  }
}

/**
 * 将壁纸图片文件保存到 IndexedDB 本地存储。
 *
 * 【输入】
 *   imgFiles — File 对象数组
 *
 * 【副作用】
 *   读取文件的 ArrayBuffer → 写入 IndexedDB wallpapers store → 显示 toast
 *
 * 【调用者】
 *   addCustomWallpapers() — 作为云端上传失败或离线时的降级方案
 */
async function _saveWallpapersToLocalDB(imgFiles) {
  if (imgFiles.length === 0) return 0;
  showLoading('保存到本地...');
  try {
    var entries = [];
    for (var k = 0; k < imgFiles.length; k++) {
      var f = imgFiles[k];
      var buf = await f.arrayBuffer();
      entries.push({ name: f.name, data: buf, size: f.size, type: f.type, addedAt: Date.now() });
    }
    await saveToLocalDB('wallpapers', entries);
    showToast('已保存本地（登录后可云端迁移上传）', 'success');
    return entries.length;
  } catch (e) {
    showToast('保存失败: ' + e.message, 'error');
    return 0;
  } finally {
    hideLoading();
  }
}

// =========================================================================
// Remove wallpaper
// =========================================================================

/**
 * 删除一张自定义壁纸（默认壁纸不可删除）。
 *
 * 【它做什么】
 *   根据 id 类型选择删除策略：
 *   - string 类型 id（local_wp_xxx）→ 从 IndexedDB 删除
 *   - number 类型 id（Supabase row id）→ 从 Supabase storage + user_files 表删除
 *
 *   删除后刷新缓存、调整索引（如果当前索引越界）、重新应用壁纸。
 *
 * 【输入】
 *   id — 壁纸标识符（string = IndexedDB 本地 / number = Supabase 云端）
 *
 * 【副作用】
 *   - 从 IndexedDB 或 Supabase 删除数据
 *   - 使壁纸缓存失效
 *   - 重新渲染圆点选择器
 *   - 可能切换壁纸（若删除的是当前壁纸）
 *
 * 【调用者】
 *   - 圆点选择器中自定义壁纸的 ✕ 按钮 click 事件
 */
async function removeCustomWallpaper(id) {
  try {
    if (typeof id === 'string') {
      await _deleteLocalWallpaper(id);
    } else if (sb) {
      if (!await window._deleteUserFile(id)) {
        showToast('删除壁纸失败，请稍后重试', 'error');
        return;
      }
    } else { return; }
  } catch (e) {
    showToast('删除壁纸失败: ' + (e.message || ''), 'error');
    return;
  }

  // 删除前面的壁纸时保持当前选择。
  invalidateWallpaperCache();
  var items = await getAllWallpapers();
  var index = items.findIndex(function(item) { return item.id === displayedWallpaper.id; });
  visibleWallpapers = items;
  await applyWallpaper(index < 0 ? Math.min(currentWallpaper, items.length - 1) : index, true);
}

// =========================================================================
// Avatar（头像）
// =========================================================================

/**
 * 加载当前登录用户的头像并显示在个人资料环上。
 *
 * 【它做什么】
 *   1. 如果 Supabase 不可用 → 使用默认头像
 *   2. 获取当前登录用户
 *   3. 查询 avatars 表（按 user_id）
 *   4. 如果有头像记录 → 显示云端头像
 *   5. 如果没有记录 → 显示默认头像
 *
 * 【副作用】
 *   修改 #avatarDisplay 元素的 style.backgroundImage 和 textContent
 *
 * 【调用者】
 *   - main.js 初始化时调用
 *   - saveAvatar() 上传成功后调用
 *   - 用户登录成功后调用
 */
var avatarGeneration = 0;
async function applyAvatar() {
  var gen = ++avatarGeneration;
  var avatarEl = document.getElementById('avatarDisplay');
  avatarEl.style.backgroundImage = 'url(static/images/default-avatar.webp)';
  avatarEl.textContent = '';
  if (!sb || !window._isLoggedIn) return;
  try {
    var user = await getCachedUser();
    if (!user || gen !== avatarGeneration) return;
    var result = await sb.from('avatars').select('storage_path').eq('user_id', user.id);
    if (gen !== avatarGeneration || !window._isLoggedIn || !result.data?.length) return;
    var url = sbPublicUrl('avatars', result.data[0].storage_path);
    // 云端图片失效时仍显示默认头像。
    avatarEl.style.backgroundImage = 'url(' + url + '), url(static/images/default-avatar.webp)';
  } catch (e) { /* 保留默认头像 */ }
}

/**
 * 上传新头像到 Supabase 并更新显示。
 *
 * 【它做什么】
 *   1. 将头像文件上传到 Supabase Storage bucket 'avatars'
 *   2. 在 avatars 表中 upsert 记录（存在则更新，不存在则插入）
 *   3. 重新调用 applyAvatar() 刷新显示
 *
 * 【输入】
 *   file — 用户选择的图片文件
 *
 * 【副作用】
 *   - 上传文件到 Supabase Storage
 *   - 写入 Supabase avatars 表
 *   - 调用 applyAvatar() 刷新显示
 *   - 显示 loading / toast
 *
 * 【调用者】
 *   #avatarInput change 事件
 */
async function saveAvatar(file) {
  if (!sb) return;
  try {
    var user = await getCachedUser();
    if (!user) return;
    showLoading('上传头像中...');
    try {
      var previous = await sb.from('avatars').select('storage_path').eq('user_id', user.id).maybeSingle();
      if (previous.error) throw previous.error;
      var previousPath = previous.data && previous.data.storage_path;
      // 生成存储路径：{user_id}/avatar/{filename}
      var path = sbStoragePath(user.id, 'avatar', file.name);
      await sbUpload('avatars', file, path);
      // upsert：同一用户只有一条头像记录
      try {
        var result = await sb.from('avatars').upsert({
          user_id: user.id,
          storage_path: path,
          updated_at: new Date(),
        }, { onConflict: 'user_id' });
        if (!result || result.error) throw (result && result.error) || new Error('头像记录写入失败');
      } catch (error) {
        try { await sbDelete('avatars', path); }
        catch (cleanupError) {
          console.warn('[wallpaper] 头像上传回滚失败:', cleanupError);
          throw new Error((error.message || '头像记录写入失败') + '；云端文件清理失败，请联系管理员');
        }
        throw error;
      }
      if (previousPath && previousPath !== path) {
        try { await sbDelete('avatars', previousPath); }
        catch (cleanupError) {
          console.warn('[wallpaper] 旧头像清理失败:', cleanupError);
          showToast('头像已更新，但旧文件清理失败，请联系管理员', 'warn');
        }
      }
    } finally {
      hideLoading();
    }
    applyAvatar();
  } catch (e) {
    showToast('上传失败: ' + e.message, 'error');
  }
}

// =========================================================================
// Event bindings（事件绑定）
// =========================================================================

/**
 * 绑定壁纸和头像相关的所有 DOM 事件。
 *
 * 【它做什么】
 *   一次性注册以下事件：
 *   - #wallpaperInput change → 上传壁纸
 *   - #wallpaperPicker click → 圆点切换 / 删除 / 上传按钮
 *   - #wallpaperPicker dragover/dragenter/dragleave/drop → 拖拽上传
 *   - #avatarRing click → 打开头像文件选择
 *   - #avatarInput change → 上传头像
 *
 * 【调用者】
 *   main.js 在 DOMContentLoaded 后调用 window.bindWallpaperEvents()
 *
 * 【为什么拖拽用 dragCounter 而不是 dragenter/dragleave 直接 toggle】
 *   拖拽进入子元素时会触发 dragleave + dragenter（冒泡），
 *   直接 toggle 会导致 drag-over 样式闪烁。dragCounter 记录进入/离开次数，
 *   只有 counter 归零时才移除样式，正确反映"鼠标是否还在 picker 区域内"。
 */
function bindWallpaperEvents() {
  // 首屏无需等待云端或 IndexedDB。
  paintWallpaper(displayedWallpaper);
  drawWallpaperDots(defaultItems);
  scheduleNextWallpaper();
  // 已开始的低优先级下载允许完成，以免切图时丢弃已收到的数据再下载一遍。
  window.bgmAudio?.addEventListener('play', function() { clearTimeout(nextWallpaperTimer); });
  window.bgmAudio?.addEventListener('pause', scheduleNextWallpaper);
  // 文件选择上传
  document.getElementById('wallpaperInput').addEventListener('change', async function() {
    if (this.files.length > 0) {
      await addCustomWallpapers(this.files);
      this.value = ''; // 清空以允许重复选择同一文件
    }
  });

  var picker = document.getElementById('wallpaperPicker');
  var wpDragCounter = 0; // 拖拽层级计数器

  // 圆点选择器：click 事件（切换壁纸 / 删除 / 上传）
  picker.addEventListener('click', function(e) {
    // B-12: 若刚刚通过触摸手势处理过（300ms 内），忽略后续 click
    // 防止移动端滑动切换后 touchend 触发的 click 再次切换壁纸
    if (Date.now() - _wpLastTouchTime < 300) return;

    // 删除按钮
    var delBtn = e.target.closest('.delete-custom[data-remove-wp-id]');
    if (delBtn) {
      e.stopPropagation();
      var $wpDelId = delBtn.getAttribute('data-remove-wp-id');
      // 判断 id 类型：纯数字 = Supabase id，否则 = IndexedDB 本地 id
      removeCustomWallpaper(/^\d+$/.test($wpDelId) ? parseInt($wpDelId) : $wpDelId);
      return;
    }
    // 上传按钮
    if (e.target.closest('#wpUploadBtn')) {
      triggerWallpaperUpload();
      return;
    }
    // 壁纸圆点
    var dot = e.target.closest('.wp-dot[data-wp-idx]');
    if (dot) {
      applyWallpaper(parseInt(dot.getAttribute('data-wp-idx')));
    }
  });

  // 鼠标扫过一排圆点时，只为停留的那张准备预览。
  var previewTimer;
  function cancelPreview() { clearTimeout(previewTimer); }
  function previewWallpaper(e) {
    cancelPreview();
    var dot = e.target.closest('.wp-dot:not(.active)');
    if (!dot || dot.style.backgroundImage) return;
    var wp = visibleWallpapers[Number(dot.dataset.wpIdx)];
    if (!wp) return;
    if (readyWallpapers.has(wp.value)) {
      dot.style.background = wp.value + ' center/cover';
      return;
    }
    previewTimer = setTimeout(async () => {
      if (!dot.isConnected || !dot.matches(':hover, :focus-within') || !canPreloadWallpaper() ||
          (pendingWallpaper && !pendingWallpaper.lowPriority)) return;
      clearTimeout(nextWallpaperTimer);
      if (await prepareWallpaper(wp, true) && dot.isConnected && dot.matches(':hover, :focus-within')) {
        dot.style.background = wp.value + ' center/cover';
      }
    }, 140);
  }
  picker.addEventListener('mouseout', cancelPreview);
  picker.addEventListener('focusout', cancelPreview);
  picker.addEventListener('click', cancelPreview);
  picker.addEventListener('mouseover', previewWallpaper);
  picker.addEventListener('focusin', previewWallpaper);
  picker.addEventListener('keydown', function(e) {
    if (!e.target.matches('.wp-dot') || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    e.target.click();
  });

  // 拖拽上传事件
  picker.addEventListener('dragover', function(e) { e.preventDefault(); e.stopPropagation(); });
  picker.addEventListener('dragenter', function(e) {
    e.preventDefault(); e.stopPropagation();
    wpDragCounter++;
    picker.classList.add('drag-over');
  });
  picker.addEventListener('dragleave', function(e) {
    e.preventDefault(); e.stopPropagation();
    wpDragCounter--;
    // 只有完全离开 picker 区域时才移除高亮
    if (wpDragCounter === 0) picker.classList.remove('drag-over');
  });
  picker.addEventListener('drop', async function(e) {
    e.preventDefault(); e.stopPropagation();
    wpDragCounter = 0;
    picker.classList.remove('drag-over');
    if (e.dataTransfer.files.length > 0) {
      await addCustomWallpapers(e.dataTransfer.files);
    }
  });

  // 头像：点击头像环 → 打开文件选择
  document.getElementById('avatarRing').addEventListener('click', function() {
    document.getElementById('avatarInput').click();
  });
  // 头像：选择文件后上传
  document.getElementById('avatarInput').addEventListener('change', async function() {
    var file = this.files[0];
    if (!file) return;
    await saveAvatar(file);
    this.value = ''; // 清空以允许重复选择同一文件
  });
}

// ---- 监听管理面板的缓存失效事件 ----
// 当管理员从管理面板审核通过了游客上传的壁纸后，EventBus 会发出此事件
// 收到后立即使本地壁纸缓存失效，下次渲染时可看到新审核通过的壁纸
if (typeof window.EventBus !== 'undefined') {
  window.EventBus.on('cache:invalidate:wallpaper', function() {
    invalidateWallpaperCache();
  });
}

// =========================================================================
// window exports（全局导出）
// =========================================================================

/** @type {typeof DEFAULT_WALLPAPERS} */
window.DEFAULT_WALLPAPERS = DEFAULT_WALLPAPERS;

/** @type {typeof getAllWallpapers} */
window.getAllWallpapers = getAllWallpapers;

/** @type {typeof applyWallpaper} */
window.applyWallpaper = applyWallpaper;

/** @type {typeof renderWallpaperDots} */
window.renderWallpaperDots = renderWallpaperDots;

/** @type {typeof triggerWallpaperUpload} */
window.triggerWallpaperUpload = triggerWallpaperUpload;

/** @type {typeof addCustomWallpapers} */
window.addCustomWallpapers = addCustomWallpapers;

/** @type {typeof removeCustomWallpaper} */
window.removeCustomWallpaper = removeCustomWallpaper;

/** @type {typeof applyAvatar} */
window.applyAvatar = applyAvatar;

/** @type {typeof saveAvatar} */
window.saveAvatar = saveAvatar;

/** @type {typeof bindWallpaperEvents} */
window.bindWallpaperEvents = bindWallpaperEvents;

/**
 * 供 admin.js 在管理员审核壁纸后强制刷新缓存。
 * 命名为 invalidateWallpaperCache（下划线前缀）表示这是内部方法，
 * 外部模块仅在特殊场景（管理面板）下使用。
 */
/** @type {typeof invalidateWallpaperCache} */
window.invalidateWallpaperCache = invalidateWallpaperCache;

// currentWallpaper 通过 getter/setter 暴露给外部
// 外部可以直接读取 window.currentWallpaper 获取当前索引，
// 或设置 window.currentWallpaper = 3 来程序化切换（但不推荐，应使用 applyWallpaper）
Object.defineProperty(window, 'currentWallpaper', {
  get: function() { return currentWallpaper; },
  set: function(v) { currentWallpaper = v; }
});

// =========================================================================
// Mobile swipe-to-switch wallpaper (touch gesture)
// 移动端滑动手势切换壁纸
// =========================================================================

/**
 * 内嵌 IIFE：移动端触摸手势子系统。
 *
 * 【它做什么】
 *   在移动端（<=540px 宽度）监听全局 touch 事件：
 *   - touchstart: 记录起始坐标
 *   - touchmove:  判断滑动方向（水平 vs 垂直），水平滑动时实时偏移背景位置
 *   - touchend:   如果水平滑动距离 >= 50px，切换到相邻壁纸
 *   - touchcancel: 清理状态
 *
 * 【为什么不在非交互区域也能滑动】
 *   isInteractingWithUI() 检测触摸目标是否在侧边栏、模态框、按钮等交互元素上。
 *   在这些元素上不触发壁纸滑动，避免与正常 UI 操作冲突。
 *   在页面空白区域（如内容区背景）滑动即可切换壁纸。
 */
(function() {
  var _touchStartX = 0;    // 触摸起始 X 坐标
  var _touchStartY = 0;    // 触摸起始 Y 坐标
  var _touchActive = false; // 触摸是否活跃（用于 move/end 判断）
  var _touchSwiping = false; // 是否已确认为水平滑动（vs 垂直滚动）
  var SWIPE_THRESHOLD = 50;  // 触发切换的最小滑动距离（px）

  /** 判断当前是否为移动端（宽度 <= 540px） */
  function isMobile() { return window.innerWidth <= 540; }

  /**
   * 判断触摸目标是否在可交互 UI 元素上。
   * 如果在侧边栏、内容面板、模态框、按钮等元素上，不应触发壁纸滑动。
   *
   * 【为什么包含这么多选择器】
   *   所有需要正常交互的元素都应排除，否则滑动切换壁纸会与
   *   页面滚动、按钮点击、模态框操作等产生手势冲突。
   */
  function isInteractingWithUI(target) {
    return target.closest('.sidebar, .content-panel, .news-sidebar, .modal-overlay, .wallpaper-picker, .bgm-player, #sakuraCanvas, button, input, textarea, select, a');
  }
  document.addEventListener('touchstart', function(e) {
    if (!isMobile() || e.touches.length !== 1) return; // 非移动端或多指 → 忽略
    if (isInteractingWithUI(e.target)) return;          // 交互元素 → 忽略
    _touchStartX = e.touches[0].clientX;
    _touchStartY = e.touches[0].clientY;
    _touchActive = true;
    _touchSwiping = false;
  }, { passive: true });

  // touchmove: 判断滑动方向，实时偏移背景位置作为视觉反馈
  document.addEventListener('touchmove', function(e) {
    if (!_touchActive) return;
    var dx = e.touches[0].clientX - _touchStartX;
    var dy = e.touches[0].clientY - _touchStartY;

    if (!_touchSwiping) {
      // 尚未确定方向：水平位移 > 12px 且水平位移 > 垂直位移 * 1.3 → 水平滑动
      // 垂直位移 > 12px → 放弃（用户想滚动页面）
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        _touchSwiping = true;
      } else if (Math.abs(dy) > 12) {
        _touchActive = false; // 垂直滚动，取消本次手势
        return;
      } else {
        return; // 尚未超过判定阈值，等待更多移动
      }
    }

    // 确认为水平滑动 → 阻止默认行为（防止页面回弹/返回手势）
    e.preventDefault();
    if (reducedMotion.matches) return;
    // 实时偏移背景位置，给用户视觉反馈（最多偏移 ±60%）
    var shift = (dx / window.innerWidth) * 60;
    document.body.style.backgroundPositionX = 'calc(50% - ' + shift + '%)';
  }, { passive: false }); // passive: false 以允许 preventDefault

  // touchend: 判断是否触发切换
  document.addEventListener('touchend', function(e) {
    if (!_touchActive) return;
    var endX = (e.changedTouches[0] || { clientX: _touchStartX }).clientX;
    var dx = endX - _touchStartX;

    // B-12: 标记触摸处理时间，防止后续 click 事件重复触发
    _wpLastTouchTime = Date.now();

    // 重置背景偏移
    document.body.style.backgroundPositionX = '';
    var wasSwiping = _touchSwiping;
    _touchActive = false;
    _touchSwiping = false;

    // 未确认为滑动 或 滑动距离不足 → 不触发切换
    if (!wasSwiping || Math.abs(dx) < SWIPE_THRESHOLD) return;

    var count = visibleWallpapers.length;
    if (count > 1) applyWallpaper((currentWallpaper + (dx > 0 ? -1 : 1) + count) % count);
  }, { passive: true });

  // touchcancel: 清理手势状态
  document.addEventListener('touchcancel', function() {
    document.body.style.backgroundPositionX = '';
    _touchActive = false;
    _touchSwiping = false;
  }, { passive: true });
})();

export { DEFAULT_WALLPAPERS, getAllWallpapers, applyWallpaper, renderWallpaperDots, triggerWallpaperUpload, addCustomWallpapers, removeCustomWallpaper, applyAvatar, saveAvatar, bindWallpaperEvents, invalidateWallpaperCache };


/** 先绑定本地阅读与导航，网络服务独立恢复。 */
import { EventBus } from './event-bus.mjs';
import { sb, showToast } from './supabase.mjs';
import { initI18n } from './i18n.js';
import './sakura.js';
// 与新版页面结构配套的模块使用独立地址，避免旧离线缓存返回不兼容的脚本。
import './anime-news.js?v=20';
import './home.js';
import './articles.js?v=20';
import './wallpaper.js';
import './bgm.js?v=20';
import './settings.js';
import './nav.js';

window._isLoggedIn = false;
window._isAdmin = false;

async function run(label, fn) {
  try {
    return await fn();
  } catch (error) {
    console.warn('[site] ' + label + ' 加载失败', error);
  }
}

// 首次打开才下载模块。并发点击复用同一次加载，失败后可再次打开重试。
function lazyPanel(name, load, bind) {
  let pending;
  return function ensure() {
    if (pending) return pending;
    const panel = document.getElementById('sec-' + name);
    panel.setAttribute('aria-busy', 'true');
    panel.inert = true;
    pending = load().then(module => {
      bind(module);
      return module;
    }).catch(error => {
      pending = null;
      console.warn('[site] ' + name, error);
      showToast('暂时无法加载，请检查网络后重新打开。', 'warn');
    }).finally(() => {
      panel.removeAttribute('aria-busy');
      panel.inert = false;
    });
    return pending;
  };
}

window.ensureCloudModule = lazyPanel('cloud', () => import('./cloud.js'), module => {
  module.bindCloudEvents();
  run('文件', module.renderFileList);
});
const loadAdmin = lazyPanel('admin', () => import('./admin.js'), module => module.bindAdminEvents());
window.ensureAdminModule = () => window._isAdmin === true ? loadAdmin() : null;
const loadComments = lazyPanel('comments', () => import('./comments.js'), module => {
  run('留言', () => module.initComments(null));
  document.getElementById('btnCommentSubmit').disabled = false;
});

EventBus.on('section:open', name => {
  if (name === 'cloud') window.ensureCloudModule();
  if (name === 'admin') window.ensureAdminModule();
  if (name === 'comments') loadComments();
});

function refreshMedia() {
  EventBus.emit('cache:invalidate:wallpaper');
  EventBus.emit('cache:invalidate:tracks');
  run('壁纸', window.renderWallpaperDots);
  if (!document.getElementById('bgmModal').classList.contains('hidden')) {
    run('音乐列表', window.renderBGMPlaylist);
  }
}

function refreshSessionData() {
  window._invalidateArticleCache();
  run('文章', window.loadArticles);
  run('头像', window.applyAvatar);
  if (window.renderFileList) run('文件', window.renderFileList);
  if (document.getElementById('newsSidebar').classList.contains('open')) {
    run('资讯', window._refreshNewsPanel);
  }
  refreshMedia();
}

let sessionRevision = 0;
function signIn(userId) {
  sessionRevision++;
  window._isLoggedIn = true;
  window._setLoginUI(true);
  run('权限', () => window._refreshAdminStatus(userId));
  run('偏好设置', window.syncSettingsFromCloud);
  refreshSessionData();
}

EventBus.on('auth:login', () => signIn());
EventBus.on('auth:logout', () => {
  sessionRevision++;
  const admin = document.getElementById('sec-admin');
  for (const id of ['adminArticleList', 'adminPendingList', 'adminWallpaperList', 'adminTrackList', 'adminNewsList', 'adminPreview']) {
    const el = document.getElementById(id);
    if (el) el.textContent = '';
  }
  admin.querySelectorAll('input, textarea').forEach(el => { el.value = ''; });
  document.querySelectorAll('input[type="password"]').forEach(el => { el.value = ''; });
  refreshSessionData();
});

async function restoreSession(late = false) {
  const revision = sessionRevision;
  const result = await sb.auth.getSession();
  if (revision !== sessionRevision) return;
  if (result.data.session) {
    signIn(result.data.session.user.id);
  } else if (late) {
    // 访问者可能已在 SDK 加载期间打开资讯或留言。
    if (document.getElementById('newsSidebar').classList.contains('open')) {
      run('资讯', window._refreshNewsPanel);
    }
    refreshMedia();
  }
  if (late && window._renderComments) run('留言', window._renderComments);
}

function bindProfile() {
  document.getElementById('btnLock').addEventListener('click', window.handleLockBtnClick);
  const edit = document.getElementById('btnSocialEdit');
  const editor = document.getElementById('socialEditor');
  edit.addEventListener('click', () => {
    const visible = editor.classList.toggle('visible');
    edit.classList.toggle('active', visible);
    edit.setAttribute('aria-expanded', String(visible));
    if (visible) editor.querySelector('input').focus();
  });
}

function init() {
  initI18n();
  window.bindNavEvents();
  window.bindSettingsEvents();
  window.bindSubmitEvents();
  bindProfile();
  run('壁纸选择器', window.bindWallpaperEvents);
  run('播放器', window.bindBGMEvents);
  run('设置', window.applyAllSettings);
  run('头像', window.applyAvatar);
  run('樱花', window.initSakura);
  run('资讯', window.initAnimeNews);

  // 文章先读公开 JSON。登录会使该请求失效，路由仅在目标仍匹配时补开详情。
  const initialHash = location.hash;
  const reading = run('文章', window.loadArticles);
  run('路由', async () => {
    if (/^#article\//.test(initialHash)) await reading;
    if (initialHash && location.hash === initialHash) window.restoreFromHash();
  });
  if (sb) run('会话', () => restoreSession());
  else window.addEventListener('site:connected', () => run('会话', () => restoreSession(true)), { once: true });
  run('壁纸', window.renderWallpaperDots);
}

init();
window.addEventListener('pagehide', () => {
  if (window.currentTrackIdx >= 0) window.safeSetItem('bgmTrackIdx', window.currentTrackIdx);
  window.safeSetItem('bgmVolume', window.bgmAudio.volume);
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(error => console.warn('[site] 离线缓存不可用', error));
}

/** 资讯侧栏。人工资讯与自动采集的公开 JSON 各自缓存，任一来源失败时保留已显示的内容。 */
import { sb, escHtml, showToast } from './supabase.mjs';
import { createCache } from './cache.mjs';
import { tSync } from './i18n.js';

const HOUR = 3600000;
let panelOpen = false;
let returnFocus = null;
let initialized = false;
let requestId = 0;
let manualItems = [];
let automaticItems = [];
let newsData = [];
let failed = false;
let waitingForClient = false;
let selectedSource = '';

async function fetchManual() {
  waitingForClient = !sb;
  if (!sb) return [];
  const query = sb.from('anime_news')
    .select('id,title,summary,content,source,url,news_date,pinned,heat')
    .order('news_date', { ascending: false })
    .order('id', { ascending: false });
  if (typeof query.abortSignal === 'function' && AbortSignal.timeout) {
    query.abortSignal(AbortSignal.timeout(10000));
  }
  const { data, error } = await query;
  if (error || !Array.isArray(data)) throw new Error('人工资讯加载失败');
  return data;
}

async function requestAutomatic(cache, timeout) {
  const res = await fetch('data/anime-news.json', { cache, signal: AbortSignal.timeout?.(timeout) });
  if (!res.ok) throw new Error('自动资讯加载失败');
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('资讯格式错误');
  return data;
}

async function fetchAutomatic(force) {
  // 显式刷新时让 SW 返回真实网络状态，离线旧副本仅用于首次打开。
  if (!force) return requestAutomatic('no-cache', 10000);
  try {
    return await requestAutomatic('reload', 8000);
  } catch (error) {
    // 仅超时才再试一次。绕开原先未响应的缓存请求，不把离线副本当作更新。
    if (error.name !== 'TimeoutError' || window.navigator.onLine === false) throw error;
    return requestAutomatic('no-store', 10000);
  }
}

const manualCache = createCache(fetchManual, HOUR);
const automaticCache = createCache(fetchAutomatic, HOUR);

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// 手工编辑的标题、正文优先。同分组中保留人工发布时间和自动源原有热度顺序。
// 自动源日期可能是未来的开播日期，不适合按它重排全部资讯。
function mergeNews(manual, automatic) {
  const items = [];
  const titles = new Set();
  const urls = new Set();
  function add(row, fromCloud) {
    const title = cleanText(row?.title);
    if (!title || row.public === false || row.published === false) return;
    const key = title.replace(/ ⭐\d+%$/, '').replace(/\s+/g, ' ').toLowerCase();
    const url = window.safeReadingUrl(cleanText(row.url));
    const link = url.split('#')[0];
    // API 缺少详情链接时会给出相同的站点首页，不应据此合并不同作品。
    const detail = link && !/^https?:\/\/[^/]+\/?$/.test(link);
    if (titles.has(key) || (detail && urls.has(link))) return;
    titles.add(key);
    if (detail) urls.add(link);
    const source = cleanText(row.source);
    const score = !fromCloud && source === 'AniList' && title.match(/ ⭐(\d+%)$/);
    // 番剧数据可能只有开播年月，采集脚本会补齐日期。
    let dateLabel = '';
    if (!fromCloud && source === 'Bilibili') dateLabel = '采集 ';
    if (!fromCloud && ['AniList', 'MyAnimeList'].includes(source)) dateLabel = '开播参考 ';
    items.push({
      id: fromCloud && Number.isSafeInteger(row.id) && row.id > 0 ? row.id : null,
      title: score ? title.slice(0, -score[0].length) : title, score: score ? score[1] : '',
      url, summary: cleanText(row.summary).replace(/^[|/]\s*/, '').replace(/^-$/, ''), content: cleanText(row.content),
      source, dateLabel, date: cleanText(fromCloud ? row.news_date : row.date).slice(0, 10),
      pinned: row.pinned === true, heat: Number(row.heat) || 0,
    });
  }
  manual.forEach(row => add(row, true));
  automatic.forEach(row => add(row, false));
  return items.sort((a, b) => Number(b.pinned) - Number(a.pinned));
}

function translate(key, fallback) {
  const message = tSync(key);
  return message === key ? fallback : message;
}

function syncStatus(state, text) {
  const status = document.getElementById('newsSyncStatus');
  if (!status) return;
  status.dataset.state = state;
  status.textContent = text;
}

function initNewsTools() {
  const list = document.getElementById('newsList');
  list.insertAdjacentHTML('beforebegin',
    '<div class="news-tools">' +
      '<input type="search" id="newsSearch" class="news-search" placeholder="搜索资讯或来源" aria-label="搜索资讯或来源" aria-controls="newsList">' +
      '<div class="news-filters" role="group" aria-label="按来源筛选" hidden></div>' +
      '<span id="newsSyncStatus" class="news-sync" role="status"></span>' +
    '</div>');
  const search = document.getElementById('newsSearch');
  function filter() {
    if (!newsData.length) return;
    renderNewsPanel();
    list.scrollTop = 0;
  }
  search.addEventListener('input', filter);
  search.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || (!search.value && !event.isComposing)) return;
    event.stopPropagation();
    if (event.isComposing) return;
    event.preventDefault();
    search.value = '';
    filter();
  });
  document.querySelector('#newsSidebar .news-filters').addEventListener('click', event => {
    const button = event.target.closest('.news-filter');
    if (!button || button.dataset.source === selectedSource) return;
    selectedSource = button.dataset.source;
    filter();
  });
  list.addEventListener('click', event => {
    if (!event.target.closest('.news-reset')) return;
    event.stopPropagation();
    selectedSource = '';
    search.value = '';
    filter();
    search.focus({ preventScroll: true });
  });
}

function updateSources(items) {
  newsData = items;
  const group = document.querySelector('#newsSidebar .news-filters');
  if (!group) return;
  const sources = [...new Set(items.map(item => item.source || '其他'))];
  if (sources.length < 2 || !sources.includes(selectedSource)) selectedSource = '';
  const previous = group.contains(document.activeElement) ? document.activeElement.dataset.source : undefined;
  group.hidden = sources.length < 2;
  group.replaceChildren(...['', ...sources].map(source => {
    const button = document.createElement('button');
    button.className = 'news-filter';
    button.type = 'button';
    button.dataset.source = source;
    button.textContent = source || '全部';
    button.setAttribute('aria-controls', 'newsList');
    return button;
  }));
  renderNewsPanel();
  if (previous !== undefined) {
    const next = group.hidden ? document.getElementById('newsSearch') :
      [...group.children].find(button => button.dataset.source === previous) || group.firstElementChild;
    next.focus({ preventScroll: true });
  }
}

function normalize(text) {
  return text.normalize('NFKC').trim().toLowerCase();
}

function renderNewsPanel() {
  const list = document.getElementById('newsList');
  if (!list) return;
  const search = document.getElementById('newsSearch');
  const terms = normalize(search.value).split(/\s+/).filter(Boolean);
  document.querySelectorAll('#newsSidebar .news-filter').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.source === selectedSource));
  });
  // 保留合并列表的下标，避免筛选后打开了相同位置的另一篇资讯。
  const matches = [];
  newsData.forEach((item, index) => {
    if (selectedSource && selectedSource !== (item.source || '其他')) return;
    if (terms.length) {
      const text = normalize([item.title, item.summary, item.content, item.source, item.date].join(' '));
      if (!terms.every(term => text.includes(term))) return;
    }
    matches.push(index);
  });
  const header = document.getElementById('newsHeaderDate');
  if (header) header.textContent = '二次元资讯' + (newsData.length ? ' · ' + matches.length + ' 条' : '');
  if (!newsData.length) {
    list.innerHTML = '<div class="news-empty" role="status">' +
      (failed ? '暂时无法加载资讯，请稍后刷新。' : '暂无资讯，稍后再来看看吧。') + '</div>';
    return;
  }
  if (!matches.length) {
    list.innerHTML = '<div class="news-empty" role="status">没有匹配的资讯' +
      '<button type="button" class="news-reset">清除筛选</button></div>';
    return;
  }

  const active = document.activeElement;
  const activeTitle = list.contains(active) ? active.closest('.news-card')?.querySelector('.news-card-open')?.textContent : null;
  list.innerHTML = matches.map(idx => {
    const item = newsData[idx];
    const source = item.source ? '<span class="news-source-tag">' + escHtml(item.source) + '</span>' : '';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(item.date)
      ? '<span>' + item.dateLabel + '<time>' + item.date + '</time></span>' : '';
    let badge = '';
    if (item.pinned) badge = '<span class="news-pin-badge">置顶</span>';
    else if (item.score) badge = '<span class="news-score">评分 ' + item.score + '</span>';
    else if (item.heat >= 80) badge = '<span class="news-heat-badge">热门</span>';
    const remove = window._isAdmin === true && item.id
      ? '<button type="button" class="inline-delete-btn news-card-del-btn" data-card-delete-news="' + item.id +
        '" aria-label="删除此资讯" title="删除此资讯">✕</button>' : '';
    const meta = source + date + badge + remove;
    return '<div class="news-card" data-news-idx="' + idx + '">' +
      (meta ? '<div class="news-card-meta">' + meta + '</div>' : '') +
      '<div class="news-card-title"><button type="button" class="news-card-open">' + escHtml(item.title) +
      '</button></div>' +
      (item.summary ? '<div class="news-card-summary">' + escHtml(item.summary) + '</div>' : '') +
      (item.url ? '<a class="news-card-link" href="' + escHtml(item.url) +
        '" target="_blank" rel="noopener noreferrer">查看来源 →</a>' : '') +
      '</div>';
  }).join('');
  if (activeTitle) {
    const next = [...list.querySelectorAll('.news-card-open')].find(button => button.textContent === activeTitle);
    (next || document.getElementById('newsSidebar'))?.focus({ preventScroll: true });
  }
}

async function loadNews(force, notify) {
  const current = ++requestId;
  const button = document.getElementById('btnNewsRefresh');
  const list = document.getElementById('newsList');
  if (button) {
    button.classList.add('spinning');
    button.disabled = true;
  }
  list?.setAttribute('aria-busy', 'true');
  syncStatus('loading', force ? '正在刷新…' : '正在加载…');
  try {
    // 首批内容到达后即可阅读，慢来源不能挡住已经返回的列表。
    function preview(rows, fromCloud) {
      if (requestId === current && !newsData.length && rows.length) {
        const first = fromCloud ? mergeNews(rows, []) : mergeNews([], rows);
        if (first.length) updateSources(first);
      }
      return rows;
    }
    const [manual, automatic] = await Promise.allSettled([
      manualCache.get(force).then(rows => preview(rows, true)),
      automaticCache.get(force).then(rows => preview(rows, false)),
    ]);
    if (current !== requestId) return;
    if (manual.status === 'fulfilled') manualItems = manual.value;
    if (automatic.status === 'fulfilled') automaticItems = automatic.value;
    failed = manual.status === 'rejected' || automatic.status === 'rejected';
    const updated = mergeNews(manualItems, automaticItems);
    if (!updated.length || JSON.stringify(updated) !== JSON.stringify(newsData)) {
      updateSources(updated);
    }
    const manualUnavailable = manual.status === 'rejected' || waitingForClient;
    if (automatic.status === 'rejected' && (manualUnavailable || !manualItems.length)) {
      syncStatus('error', updated.length ? '刷新失败，已保留原列表' : '资讯加载失败');
      if (notify) showToast(translate('news.refreshFailed', '刷新失败，请稍后重试'), 'warn');
    } else if (automatic.status === 'rejected') {
      syncStatus('partial', '自动资讯暂未更新');
      if (notify) showToast(translate('news.manualOnly', '云端资讯已刷新，自动资讯刷新失败'), 'warn');
    } else if (manualUnavailable) {
      syncStatus('partial', '云端资讯暂未更新');
      if (notify) showToast(translate('news.automaticOnly', '自动资讯已刷新，云端资讯暂时无法更新'), 'warn');
    } else {
      syncStatus('ready', force ? '已刷新' : '已加载');
      if (notify) showToast(translate('news.updated', '资讯已更新'), 'success');
    }
  } finally {
    if (current === requestId) {
      list?.setAttribute('aria-busy', 'false');
      if (button) {
        button.classList.remove('spinning');
        button.disabled = false;
      }
    }
  }
}

async function getNews() {
  const [manual, automatic] = await Promise.allSettled([manualCache.get(), automaticCache.get()]);
  return mergeNews(manual.status === 'fulfilled' ? manual.value : manualItems,
    automatic.status === 'fulfilled' ? automatic.value : automaticItems);
}

function refreshNews() {
  return loadNews(true, true);
}

async function deleteNewsItem(id) {
  if (window._isAdmin !== true || !Number.isSafeInteger(id) || id <= 0 ||
      !newsData.some(item => item.id === id)) return;
  if (!sb) {
    showToast(translate('news.serviceDown', '服务不可用，请稍后重试'), 'warn');
    return;
  }
  if (!window.confirm(translate('admin.newsDeleteConfirm', '确定删除这条资讯？'))) return;
  try {
    const result = await sb.from('anime_news').delete().eq('id', id).select('id');
    if (result.error || result.data?.length !== 1) throw new Error('资讯未删除');
  } catch {
    showToast('删除失败，请稍后重试', 'warn');
    return;
  }
  manualItems = manualItems.filter(item => item.id !== id);
  manualCache.invalidate();
  showToast(translate('news.deleted', '已删除'), 'success');
  if (window.EventBus) window.EventBus.emit('news:refresh');
  else await loadNews(true, false);
}

function openNewsDetail(item, trigger) {
  if (!item) return;
  document.getElementById('articleModalTitle').textContent = item.title;
  document.getElementById('articleModalMeta').textContent =
    [item.source || '二次元资讯', item.date && item.dateLabel + item.date, item.score && '评分 ' + item.score]
      .filter(Boolean).join(' · ');
  document.getElementById('articleModalTags').replaceChildren();
  for (const id of ['articleModalCover', 'articleModalSpoilerWarn']) {
    const element = document.getElementById(id);
    if (element) element.style.display = 'none';
  }
  const body = document.getElementById('articleModalContent');
  if (item.content) body.innerHTML = window.renderMarkdown(item.content);
  else body.textContent = item.summary || (item.url ? '完整内容请前往原文查看。' : '暂无详细内容。');
  window.setReadingLink(item.url, '查看原文');
  window.showReadingModal(trigger);
}

function openNewsPanel() {
  const panel = document.getElementById('newsSidebar');
  if (!panel || panelOpen) return;
  panelOpen = true;
  returnFocus = document.activeElement;
  panel.removeAttribute('inert');
  panel.classList.add('open');
  const button = document.getElementById('btnNewsToggle');
  button?.classList.add('active');
  button?.setAttribute('aria-expanded', 'true');
  if (window.EventBus) window.EventBus.emit('news:panelOpened');
  else window.onNewsPanelOpened?.();
  panel.focus({ preventScroll: true });
  // 如果首次打开时 SDK 已经就绪，补取页面初始化时跳过的人工资讯。
  if (waitingForClient && sb) {
    manualCache.invalidate();
    loadNews(false, false);
  }
}

function closeNewsPanel() {
  if (!panelOpen) return;
  panelOpen = false;
  const panel = document.getElementById('newsSidebar');
  const button = document.getElementById('btnNewsToggle');
  if (panel.contains(document.activeElement)) {
    const nav = document.querySelector('.side-nav-item[data-section="news"]');
    const target = returnFocus?.isConnected && !returnFocus.closest('[inert]') &&
      returnFocus !== document.body ? returnFocus : (nav || button);
    target?.focus({ preventScroll: true });
  }
  returnFocus = null;
  panel.classList.remove('open');
  panel.setAttribute('inert', '');
  button?.classList.remove('active');
  button?.setAttribute('aria-expanded', 'false');
  if (window.EventBus) window.EventBus.emit('news:panelClosed');
  else window.onNewsPanelClosed?.();
}

function toggleNewsPanel() {
  if (panelOpen) closeNewsPanel();
  else openNewsPanel();
}

function scheduleNextRefresh() {
  const next = new Date();
  next.setHours(next.getHours() + 1, 2, 0, 0);
  window.setTimeout(async () => {
    await loadNews(true, false);
    scheduleNextRefresh();
  }, next.getTime() - Date.now());
}

// main 在等待登录前同步初始化面板。导航及 #news 路由无需等待数据。
function initAnimeNews() {
  const panel = document.getElementById('newsSidebar');
  if (initialized || !panel) return;
  initialized = true;
  if (!panelOpen) panel.setAttribute('inert', '');
  initNewsTools();
  const trigger = document.getElementById('btnNewsToggle');
  trigger?.setAttribute('aria-expanded', String(panelOpen));
  trigger?.addEventListener('click', toggleNewsPanel);
  document.getElementById('btnCloseNews')?.addEventListener('click', closeNewsPanel);
  document.getElementById('btnNewsRefresh')?.addEventListener('click', refreshNews);
  const header = document.getElementById('newsHeaderDate');
  if (header) {
    header.textContent = '二次元资讯';
    header.setAttribute('aria-live', 'polite');
    header.setAttribute('aria-atomic', 'true');
  }
  document.getElementById('newsList')?.addEventListener('click', event => {
    if (event.target.closest('.news-card-link')) return;
    const remove = event.target.closest('[data-card-delete-news]');
    if (remove) {
      event.stopPropagation();
      deleteNewsItem(Number(remove.dataset.cardDeleteNews));
      return;
    }
    const card = event.target.closest('.news-card[data-news-idx]');
    if (card) {
      event.stopPropagation();
      openNewsDetail(newsData[Number(card.dataset.newsIdx)], card.querySelector('.news-card-open'));
    }
  });
  document.addEventListener('click', event => {
    if (!panelOpen || event.target.closest(
      '#newsSidebar, #btnNewsToggle, .side-nav-item, #btnMore, .more-menu, #btnBgm, .bgm-player, .wallpaper-picker, ' +
      '[data-home-section="news"], .modal-overlay, #articleModal')) return;
    closeNewsPanel();
  });

  window.EventBus?.on('news:refresh', () => loadNews(true, false));
  function updatePermissions() {
    if (newsData.length) renderNewsPanel();
  }
  window.EventBus?.on('auth:role', updatePermissions);
  window.EventBus?.on('auth:logout', updatePermissions);
  scheduleNextRefresh();
  return loadNews(false, false);
}

window.initAnimeNews = initAnimeNews;
window._refreshNewsPanel = () => loadNews(true, false);
window._getNewsData = getNews;
window.openNewsPanel = openNewsPanel;
window.closeNewsPanel = closeNewsPanel;
window.toggleNewsPanel = toggleNewsPanel;

export { initAnimeNews, openNewsPanel, closeNewsPanel, toggleNewsPanel, refreshNews, getNews };

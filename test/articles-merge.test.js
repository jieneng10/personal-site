import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const cloud = vi.hoisted(() => ({ order: vi.fn(), eq: vi.fn() }));
vi.mock('../js/supabase.mjs', () => ({
  sb: { from: () => ({ select: () => cloud }) },
  getCachedUser: vi.fn(), showLoading: vi.fn(), hideLoading: vi.fn(), showToast: vi.fn(),
  escHtml: value => String(value ?? ''),
}));

const article = { id: 1, title: '静态稿', public: true, tags: ['随笔'], date: '2026-03-10', content: '第一篇正文' };
const $ = selector => document.querySelector(selector);
const cards = () => Array.from(document.querySelectorAll('#articleGrid .article-title'), el => el.textContent);
const home = () => window.renderHomeReading.mock.lastCall[0];
const go = hash => {
  window.history.replaceState(null, '', hash);
  window.restoreFromHash();
};

beforeEach(async () => {
  vi.resetModules();
  const dom = new JSDOM(index, { url: 'https://example.test/personal-site/?preview=1' });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([article])));
  cloud.eq.mockReset().mockReturnThis();
  cloud.order.mockReset().mockResolvedValue({ data: [] });
  window.renderHomeReading = vi.fn();
  window.renderMarkdown = text => text;
  await import('../js/event-bus.mjs');
  await import('../js/articles.js');
  await import('../js/nav.js');
  window.bindNavEvents();
});

afterEach(() => {
  window.close();
  vi.unstubAllGlobals();
});

describe('文章列表和首页共用真实加载逻辑', () => {
  it.each([false, true])('静态稿必须明确公开，登录状态 %s', async loggedIn => {
    window._isLoggedIn = loggedIn;
    fetch.mockResolvedValueOnce(Response.json([
      article, { id: 2, public: false }, { id: 3 }, { id: 4, public: 'true' },
    ]));
    await window.loadArticles();
    expect(cloud.order).toHaveBeenCalledTimes(loggedIn ? 1 : 0);
    expect(cards()).toEqual(['静态稿']);
    expect(home().map(a => a.id)).toEqual([1]);
    expect(window.openArticleById(2)).toBe(false);
  });

  it('云端同 ID 优先，日期降序，首页排除非公开稿和列表筛选的影响', async () => {
    window._isLoggedIn = true;
    cloud.order.mockResolvedValueOnce({ data: [
      { ...article, id: '1', title: '云端稿', content: '云端正文', created_at: '2026-01-01' },
      { ...article, id: 2, title: '账号文章', public: false, tags: null },
    ] });
    fetch.mockResolvedValueOnce(Response.json([article, { ...article, id: 3, title: '新稿', date: '2026-06-01' }]));
    await window.loadArticles();
    expect(cloud.eq).toHaveBeenCalledWith('published', true);
    expect(cards()).toEqual(['新稿', '账号文章', '云端稿']);
    expect(document.querySelectorAll('.filter-tag')).toHaveLength(2);
    window.setFilter('随笔');
    expect(cards()).toEqual(['新稿', '云端稿']);
    $('#articleSearch').value = '没有匹配的结果';
    $('#articleSearch').dispatchEvent(new window.Event('input'));
    expect(cards()).toEqual([]);
    expect(home().map(a => a.title)).toEqual(['新稿', '云端稿']);
    expect(window.openArticleById(1)).toBe(true);
    expect($('#articleModalContent').textContent).toBe('云端正文');
  });

  it('云端出错时回退公开数据，所有来源不可用时呈现空列表', async () => {
    window._isLoggedIn = true;
    cloud.order.mockResolvedValue({ error: true });
    await window.loadArticles();
    expect(cards()).toEqual(['静态稿']);
    window._invalidateArticleCache();
    fetch.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    await window.loadArticles();
    expect(cards()).toEqual([]);
    expect(home()).toEqual([]);
    expect($('#articleGrid .empty-state')).toBeTruthy();
    expect(window.openArticleById(1)).toBe(false);
  });

  it('登出后清空旧正文、两种列表视图和首页，迟到结果不能回填', async () => {
    window._isLoggedIn = true;
    const privateRow = { id: 2, title: '账号文章', content: '账号正文', public: false };
    cloud.order.mockResolvedValueOnce({ data: [privateRow] });
    await window.loadArticles();
    $('#viewToggle [data-view="timeline"]').click();
    expect($('[data-article-id="2"] .save-article')).toBeNull();
    window.openArticleDetail(2);
    expect($('#readerSave').hidden).toBe(true);
    $('#readerSave').click();
    expect(window.localStorage.getItem('articleBookmarks')).toBeNull();
    window._invalidateArticleCache();
    let resolve;
    cloud.order.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const pending = window.loadArticles();
    await vi.waitFor(() => expect(cloud.order).toHaveBeenCalledTimes(2));
    window._isLoggedIn = false;
    window.EventBus.emit('auth:logout');
    expect(home()).toEqual([]);
    expect(document.body.textContent).not.toContain('账号文章');
    expect($('#articleModalContent').textContent).toBe('');
    await window.loadArticles();
    resolve({ data: [privateRow] });
    await pending;
    await window.loadArticles();
    expect(home().map(a => a.title)).toEqual(['静态稿']);
    expect(window.openArticleDetail(2)).toBe(false);
    expect(document.body.textContent).not.toContain('账号文章');
  });
});

describe('阅读弹窗和导航', () => {
  it('首页打开文章，关闭后焦点回到原按钮，桌面面板保持展开', async () => {
    await window.loadArticles();
    const trigger = document.createElement('button');
    $('#sec-home').append(trigger);
    window.openArticleDetail(1, trigger);
    expect(document.activeElement).toBe($('#btnArticleModalClose'));
    $('#btnArticleModalClose').click();
    expect($('#articleModal.hidden')).toBeTruthy();
    expect($('#contentPanel.open #sec-home.active')).toBeTruthy();
    expect(document.activeElement).toBe(trigger);
  });

  it('首次打开资讯可直接创建来源链接并回焦，重新打开无效链接时清除旧链接', () => {
    const trigger = $('#btnNewsToggle');
    window.setReadingLink('https://example.test/news', '查看原文');
    $('#articleModal .modal').scrollTop = 120;
    window.showReadingModal(trigger);
    expect($('#articleModal .modal').scrollTop).toBe(0);
    expect($('#articleModalLinkWrap a').href).toBe('https://example.test/news');
    window.setReadingLink('data:text/plain,example', '无效');
    expect($('#articleModalLinkWrap a')).toBeNull();
    $('#btnArticleModalClose').click();
    expect(document.activeElement).toBe(trigger);
  });

  it('直达文章同步打开，关闭回到列表并保留查询参数', async () => {
    await window.loadArticles();
    go('#article/1');
    expect($('#articleModal:not(.hidden)')).toBeTruthy();
    $('#articleModal .modal').scrollTop = 100;
    window.restoreFromHash();
    expect($('#articleModal .modal').scrollTop).toBe(100);
    $('#btnArticleModalClose').click();
    expect(window.location.hash).toBe('#articles');
    expect(document.activeElement).toBe($('#articleGrid .article-title'));
    $('#panelClose').click();
    expect(window.location.search).toBe('?preview=1');
    expect(window.location.hash).toBe('');
  });

  it.each([false, true])('数据未就绪时只恢复仍生效的文章链接，已切换页面 %s', async moved => {
    go('#article/1');
    expect($('#articleModal.hidden')).toBeTruthy();
    if (moved) window.switchSection('comments');
    await window.loadArticles();
    expect(!!$('#articleModal.hidden')).toBe(moved);
    expect(window.location.hash).toBe(moved ? '#comments' : '#article/1');
  });

  it('资讯直达、首页入口和关闭同步导航，并按需通知其他栏目', () => {
    window.openNewsPanel = () => window.EventBus.emit('news:panelOpened');
    window.closeNewsPanel = () => window.EventBus.emit('news:panelClosed');
    const opened = vi.fn();
    window.EventBus.on('section:open', opened);
    go('#news');
    expect(window.location.hash).toBe('#news');
    expect($('#contentPanel.open')).toBeNull();
    window.switchSection('home');
    $('[data-home-section="news"]').click();
    expect(window.location.hash).toBe('#news');
    expect($('.side-nav-item[data-section="news"].active')).toBeTruthy();
    window.closeNewsPanel();
    expect(window.location.hash).toBe('');
    window.switchSection('cloud');
    expect(opened).toHaveBeenLastCalledWith('cloud');
    go('#admin');
    expect($('#sec-admin.active')).toBeNull();
    window._isAdmin = true;
    window.restoreFromHash();
    expect($('#sec-admin.active')).toBeTruthy();
  });

  it.each(['ready', 'leave', 'logout'])('文章编辑等待管理模块并复核当前页面与身份 %s', async action => {
    window._isAdmin = true;
    let resolve;
    const ready = new Promise(done => { resolve = done; });
    window.ensureAdminModule = vi.fn(() => ready);
    window._editArticleById = vi.fn();
    await window.loadArticles();
    window.switchSection('articles');
    $('[data-card-edit-article]').click();
    expect(window.ensureAdminModule).toHaveBeenCalledOnce();
    expect(window._editArticleById).not.toHaveBeenCalled();
    if (action === 'leave') window.switchSection('home');
    if (action === 'logout') window._isAdmin = false;
    resolve();
    await ready;
    if (action === 'ready') expect(window._editArticleById).toHaveBeenCalledWith(1);
    else expect(window._editArticleById).not.toHaveBeenCalled();
  });

  it('窄屏轻触、表单操作和手势取消不收起面板，只有下滑才关闭', () => {
    window.innerWidth = 390;
    window.switchSection('articles');
    function swipe(target, distance, end = 'touchend') {
      for (const [type, y] of [['touchstart', 0], ['touchmove', distance], [end, distance]]) {
        const event = new window.Event(type, { bubbles: true, cancelable: true });
        event.touches = [{ clientX: 100, clientY: y }];
        target.dispatchEvent(event);
      }
    }
    swipe($('#panelBody'), 8);
    swipe($('#articleSearch'), 120);
    swipe($('#panelBody'), 120, 'touchcancel');
    expect($('#contentPanel.open')).toBeTruthy();
    expect($('#contentPanel').style.transform).toBe('');
    swipe($('.panel-header'), 120);
    expect($('#contentPanel.open')).toBeNull();
    expect(window.location.hash).toBe('');
  });
});

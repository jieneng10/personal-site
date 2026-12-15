import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

let dom, cloud, fetchLocal, news;
const byId = id => document.getElementById(id);
const titles = () => [...document.querySelectorAll('.news-card-open')].map(button => button.textContent);
const json = rows => new Response(JSON.stringify(rows));

beforeEach(async () => {
  vi.resetModules();
  dom = new JSDOM('<body>' +
    '<button data-home-section="news">资讯</button><button id="btnNewsToggle"></button>' +
    '<div id="newsSidebar" tabindex="-1"><span id="newsHeaderDate"></span>' +
    '<button id="btnNewsRefresh"></button><button id="btnCloseNews"></button>' +
    '<div id="newsList">加载中...</div></div>' +
    '<div id="articleModal" class="modal-overlay hidden"><div id="articleModalTitle"></div>' +
    '<div id="articleModalMeta"></div><div id="articleModalTags"></div>' +
    '<div id="articleModalContent"></div></div>', { url: 'https://site.example/personal-site/' });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  cloud = vi.fn().mockResolvedValue({ data: [] });
  fetchLocal = vi.fn().mockResolvedValue(json([]));
  vi.stubGlobal('fetch', fetchLocal);
  window.sb = {
    from: () => ({
      select() { return this; },
      order() { return this; },
      then(resolve, reject) { return cloud().then(resolve, reject); },
    }),
  };
  window.escHtml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  window.showToast = vi.fn();
  window.safeReadingUrl = url => /^https?:\/\//.test(url) ? url : '';
  window.setReadingLink = vi.fn();
  window.showReadingModal = vi.fn();
  await import('../js/event-bus.mjs');
  news = await import('../js/anime-news.js');
});

afterEach(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

describe('anime news', () => {
  it('opens immediately from home while requests are pending and binds only once', async () => {
    const pending = Promise.withResolvers();
    cloud.mockReturnValue(pending.promise);
    const init = window.initAnimeNews();
    window.initAnimeNews();
    const link = document.querySelector('[data-home-section="news"]');
    link.addEventListener('click', window.openNewsPanel);
    link.focus();
    link.click();
    expect(byId('newsSidebar').classList.contains('open')).toBe(true);
    expect(byId('newsList').getAttribute('aria-busy')).toBe('true');
    expect(byId('newsHeaderDate').textContent).toBe('二次元资讯');
    pending.resolve({ data: [] });
    await init;
    expect(cloud).toHaveBeenCalledTimes(1);
    expect(byId('newsList').textContent).toContain('暂无资讯');
    byId('btnCloseNews').click();
    expect(document.activeElement).toBe(link);
    expect(byId('newsSidebar').hasAttribute('inert')).toBe(true);
    byId('btnNewsToggle').click();
    expect(byId('btnNewsToggle').getAttribute('aria-expanded')).toBe('true');
  });

  it('shows the automatic feed while waiting for a slow manual source', async () => {
    const pending = Promise.withResolvers();
    cloud.mockReturnValue(pending.promise);
    fetchLocal.mockResolvedValueOnce(json([{ title: '快讯' }]));
    const init = news.initAnimeNews();
    news.openNewsPanel();
    await vi.waitFor(() => expect(titles()).toEqual(['快讯']));
    document.querySelector('.news-card-open').focus();
    pending.resolve({ data: [{ id: 1, title: '人工' }] });
    await init;
    expect(titles()).toEqual(['人工', '快讯']);
    expect(document.activeElement.textContent).toBe('快讯');
  });

  it('keeps manual edits, prioritizes pinned news and makes static items read-only', async () => {
    window._isAdmin = true;
    cloud.mockResolvedValue({ data: [
      { id: 4, title: 'News A', url: 'https://site.example/a', news_date: '2025-04-05' },
      { id: 5, title: '人工置顶', pinned: true },
    ] });
    fetchLocal.mockResolvedValueOnce(json([
      { id: 1, title: '其他资讯' }, { title: 'news a ⭐90%' },
      { title: '同一链接', url: 'https://site.example/a#tag' },
      { title: '采集置顶', pinned: true }, { title: '不应发布', public: false },
      { title: '未来开播', date: '2099-03-03' }, { title: '' }, null,
    ]));
    await news.initAnimeNews();
    expect(titles()).toEqual(['人工置顶', '采集置顶', 'News A', '其他资讯', '未来开播']);
    expect(document.querySelectorAll('[data-card-delete-news]')).toHaveLength(2);
    expect((await news.getNews())[3].id).toBeNull();
    expect(byId('newsHeaderDate').textContent).toContain('5 条');
    expect(fetchLocal).toHaveBeenCalledTimes(1);
    window._isAdmin = false;
    window.EventBus.emit('auth:logout');
    expect(document.querySelector('[data-card-delete-news]')).toBeNull();
  });

  it('retries a timed-out refresh once and keeps the last response if both attempts time out', async () => {
    await news.initAnimeNews();
    const timeout = new DOMException('timed out', 'TimeoutError');
    fetchLocal.mockRejectedValueOnce(timeout).mockResolvedValueOnce(json([{ title: '重试成功' }]));
    await news.refreshNews();
    expect(titles()).toEqual(['重试成功']);
    expect(fetchLocal).toHaveBeenLastCalledWith('data/anime-news.json', expect.objectContaining({ cache: 'no-store' }));
    fetchLocal.mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout);
    await news.refreshNews();
    expect(fetchLocal).toHaveBeenCalledTimes(5);
    expect(titles()).toEqual(['重试成功']);
    expect(byId('btnNewsRefresh').disabled).toBe(false);
    expect(byId('newsSyncStatus').dataset.state).toBe('error');
  });

  it('retains previous items on failed refresh while applying a successful source', async () => {
    cloud.mockResolvedValueOnce({ data: [{ id: 1, title: '人工' }] });
    fetchLocal.mockResolvedValueOnce(json([{ title: '采集' }]));
    await news.initAnimeNews();
    cloud.mockResolvedValueOnce({ error: new Error('unreachable') });
    fetchLocal.mockResolvedValueOnce(json([{ title: '新采集' }]));
    await news.refreshNews();
    expect(titles()).toEqual(['人工', '新采集']);
    expect(window.showToast).toHaveBeenLastCalledWith('自动资讯已刷新，云端资讯暂时无法更新', 'warn');
    expect(fetchLocal).toHaveBeenLastCalledWith('data/anime-news.json', expect.objectContaining({ cache: 'reload' }));
    cloud.mockRejectedValueOnce(new Error('offline'));
    fetchLocal.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    await news.refreshNews();
    expect(titles()).toEqual(['人工', '新采集']);
    expect(window.showToast).toHaveBeenLastCalledWith('刷新失败，请稍后重试', 'warn');
    cloud.mockResolvedValueOnce({ data: [{ id: 2, title: '人工更新' }] });
    fetchLocal.mockRejectedValueOnce(new Error('offline'));
    await news.refreshNews();
    expect(titles()).toEqual(['人工更新', '新采集']);
    expect(window.showToast).toHaveBeenLastCalledWith('云端资讯已刷新，自动资讯刷新失败', 'warn');
    expect(byId('btnNewsRefresh').disabled).toBe(false);
    expect(window.showToast).not.toHaveBeenCalledWith(expect.anything(), 'success');
  });

  it('distinguishes a failed initial load from a valid empty list and allows a retry', async () => {
    cloud.mockRejectedValueOnce(new Error('offline'));
    fetchLocal.mockResolvedValueOnce(json({ error: true }));
    await news.initAnimeNews();
    expect(byId('newsList').textContent).toContain('无法加载');
    await news.refreshNews();
    expect(byId('newsList').textContent).toContain('暂无资讯');
    expect(window.showToast).toHaveBeenLastCalledWith(expect.anything(), 'success');
  });

  it('shares the reading modal without closing the panel and treats summaries as text', async () => {
    fetchLocal.mockResolvedValueOnce(json([{ title: '单条新闻', summary: '<img src="invalid">', url: 'data:,invalid' }]));
    await news.initAnimeNews();
    news.openNewsPanel();
    const trigger = document.querySelector('.news-card-open');
    trigger.click();
    expect(window.showReadingModal).toHaveBeenCalledWith(trigger);
    expect(window.setReadingLink).toHaveBeenCalledWith('', '查看原文');
    expect(document.querySelector('.news-card-link')).toBeNull();
    expect(byId('articleModalContent').textContent).toBe('<img src="invalid">');
    expect(byId('articleModalContent').childElementCount).toBe(0);
    byId('articleModalContent').click();
    expect(byId('newsSidebar').classList.contains('open')).toBe(true);
    document.body.click();
    expect(byId('newsSidebar').classList.contains('open')).toBe(false);
  });
});

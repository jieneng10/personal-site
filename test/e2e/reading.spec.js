import { test, expect } from '@playwright/test';

// 延迟和失败都由本地路由控制，避免真实 CDN、云端会话及离线缓存干扰断言。
test.use({ serviceWorkers: 'block' });
const articles = [
  { id: 1, title: '夏日随笔', date: '2026-07-01', public: true },
  { id: 2, title: '春天的歌单', date: '2026-04-03', public: true, recommended: true },
  { id: 3, title: '未公开', date: '2026-08-01', public: false, recommended: true },
  { id: 4, title: '缺少公开标记', date: '2026-09-01', recommended: true },
];
const news = [{ title: '夏季新番', summary: '七月播出', url: 'https://example.org/news/1' }];

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  await page.route('**/data/articles.json', route => route.fulfill({ json: articles }));
  await page.route('**/data/anime-news.json', route => route.fulfill({ json: news }));
});

async function checkClose(page, trigger, panel) {
  await trigger.click();
  await expect(page.locator('#btnArticleModalClose')).toBeFocused();
  await page.locator('#btnArticleModalClose').click();
  await expect(page.locator('#articleModal')).toBeHidden();
  await expect(page.locator(panel)).toHaveClass(/\bopen\b/);
  await expect(trigger).toBeFocused();
}

test('首页精选和搜索时间线关闭后恢复原处，导航不播放音乐', async ({ page }) => {
  await page.addInitScript(() => {
    window.playAttempts = 0;
    HTMLMediaElement.prototype.play = async () => { window.playAttempts++; };
  });
  await page.goto('/index.html');
  await expect(page.locator('.reading-feature')).toContainText('春天的歌单');
  await expect(page.locator('.reading-row')).toHaveCount(1);
  await expect(page.locator('.reading-row')).toContainText('夏日随笔');
  await checkClose(page, page.locator('.reading-feature'), '#contentPanel');
  await expect(page.locator('#sec-home')).toBeVisible();

  await page.locator('[data-home-section="articles"]').click();
  await expect(page.locator('.article-card')).toHaveCount(2);
  await checkClose(page, page.locator('.article-title').first(), '#contentPanel');
  await page.locator('#articleSearch').fill('夏日');
  await page.locator('[data-view="timeline"]').click();
  const title = page.locator('.timeline-item-title');
  await expect(title).toHaveText('夏日随笔');
  await checkClose(page, title, '#contentPanel');
  await expect(page.locator('#articleSearch')).toHaveValue('夏日');
  await expect(page.locator('.timeline-item')).toHaveCount(1);
  expect(await page.evaluate(() => window.playAttempts)).toBe(0);
});

test('首页可立即打开慢网资讯，详情关闭后保留列表，刷新失败后可重试', async ({ page }) => {
  const gate = Promise.withResolvers();
  let response = news;
  await page.route('**/data/anime-news.json', async route => {
    await gate.promise;
    return response ? route.fulfill({ json: response }) : route.abort();
  });
  await page.goto('/index.html', { waitUntil: 'domcontentloaded' });
  try {
    await page.locator('[data-home-section="news"]').click();
    await expect(page.locator('#newsSidebar.open')).toBeVisible();
    await expect(page.locator('#newsList')).toHaveAttribute('aria-busy', 'true');
  } finally {
    gate.resolve();
  }
  const title = page.locator('.news-card-open');
  await expect(title).toHaveText('夏季新番');
  await checkClose(page, title, '#newsSidebar');
  await expect(page).toHaveURL(/#news$/);
  response = null;
  await page.locator('#btnNewsRefresh').click();
  await expect(page.locator('#toastMsg')).toContainText('刷新失败');
  await expect(title).toHaveText('夏季新番');
  response = [{ title: '秋季新番' }];
  await page.locator('#btnNewsRefresh').click();
  await expect(title).toHaveText('秋季新番');
  await page.locator('#btnCloseNews').click();
  await expect(page.locator('#newsSidebar.open')).toHaveCount(0);
  await expect(page).not.toHaveURL(/#news$/);
});

test('分享链接可直接阅读，资讯和文章互不等待', async ({ page }) => {
  const gate = Promise.withResolvers();
  await page.route('**/data/anime-news.json', async route => {
    await gate.promise;
    await route.fulfill({ json: news });
  });
  await page.goto('/index.html#article/1', { waitUntil: 'domcontentloaded' });
  try {
    await expect(page.locator('#articleModalTitle')).toHaveText('夏日随笔');
    await page.locator('#btnArticleModalClose').click();
    await expect(page).toHaveURL(/#articles$/);
    await expect(page.locator('#contentPanel.open #sec-articles')).toBeVisible();
  } finally {
    gate.resolve();
  }
  await page.goto('/index.html#news');
  await page.reload();
  await expect(page.locator('#newsSidebar.open .news-card-open')).toHaveText('夏季新番');
  await expect(page).toHaveURL(/#news$/);
});

test('修订文章保留首发日期，查阅资料时保留阅读页', async ({ page }) => {
  await page.route('**/data/articles.json', route => route.fulfill({ json: [{
    ...articles[0], revised: '2026-12-13', content: '[资料页](https://example.org/book/1)',
  }] }));
  await page.goto('/index.html#article/1');
  await expect(page.locator('#articleModalMeta')).toContainText('2026-07-01 · 修订于 2026-12-13');
  const link = page.locator('#articleModalContent a');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(link).toHaveAttribute('href', 'https://example.org/book/1');
});

test('分享文章返回较慢时，切换到其他栏目不会被迟到的详情拉回', async ({ page }) => {
  const gate = Promise.withResolvers();
  await page.route('**/data/articles.json', async route => {
    await gate.promise;
    await route.fulfill({ json: articles });
  });
  await page.goto('/index.html#article/1', { waitUntil: 'domcontentloaded' });
  try {
    await page.locator('.side-nav-item[data-section="news"]').click();
    await expect(page.locator('#newsSidebar.open .news-card-open')).toHaveText('夏季新番');
  } finally {
    gate.resolve();
  }
  await expect(page.locator('.article-card')).toHaveCount(2);
  await expect(page.locator('#articleModal')).toBeHidden();
  await expect(page).toHaveURL(/#news$/);
});

test('空列表保留导航，单篇或无推荐时选最新公开文章', async ({ page }) => {
  let rows = [];
  await page.route('**/data/articles.json', route => route.fulfill({ json: rows }));
  await page.goto('/index.html');
  await expect(page.locator('#homeReading')).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.reading-feature')).toHaveCount(0);
  await expect(page.locator('[data-home-section="articles"]')).toBeVisible();
  rows = [articles[0]];
  await page.reload();
  await expect(page.locator('.reading-feature')).toContainText('夏日随笔');
  await expect(page.locator('.reading-row')).toHaveCount(0);
  rows = [{ ...articles[1], recommended: false }, articles[0]];
  await page.reload();
  await expect(page.locator('.reading-feature')).toContainText('夏日随笔');
  await expect(page.locator('.reading-row')).toContainText('春天的歌单');
});

test('手机端签名按纯文本保存，文章开关在重新加载后仍有效', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/index.html#settings');
  const signature = '<b>我的签名 & 歌单</b>';
  await page.locator('#settingSignature').fill(signature);
  await page.locator('#toggleArticles').click();
  await expect(page.locator('#toggleArticles')).toHaveAttribute('aria-checked', 'false');
  await page.locator('.side-nav-item[data-section="home"]').click();
  await page.reload();
  await expect(page.locator('#homeReading')).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.signature')).toHaveText(signature);
  await expect(page.locator('#homeReading')).toBeHidden();
  await expect(page.locator('.side-nav-item[data-section="articles"]')).toBeHidden();
  await page.locator('.side-nav-item[data-section="settings"]').click();
  await page.locator('#toggleArticles').click();
  await page.locator('.side-nav-item[data-section="home"]').click();
  await expect(page.locator('.reading-feature')).toBeVisible();
});

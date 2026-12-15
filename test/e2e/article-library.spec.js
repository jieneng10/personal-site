import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

const articles = [
  { id: 41, title: '夏日随笔', date: '2026-07-02', public: true, tags: ['随笔'], recommended: true,
    content: 'Key 的音乐\n\n' + '这一段用来测试长文章的阅读进度。\n\n'.repeat(75) },
  { id: 42, title: '春天的片尾曲', date: '2025-04-02', public: true, tags: ['音乐'], content: 'Key 的作品' },
];

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  await page.route('**/data/articles.json', route => route.fulfill({ json: articles }));
  await page.goto('/index.html#articles');
  await expect(page.locator('#articleCount')).toHaveText('2 篇');
});

test('正文搜索、标签和时间线可组合使用，清除条件时保留面板', async ({ page }) => {
  const search = page.locator('#articleSearch');
  const toggle = page.locator('#tagToggle');
  await search.fill('ＫＥＹ 夏日');
  await expect(page.locator('.article-title')).toHaveText('夏日随笔');
  await toggle.click();
  await page.locator('.filter-tag[data-filter="音乐"]').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#articleCount')).toHaveText('0 篇');
  await page.locator('.reset-articles').click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await page.locator('#viewToggle [data-view="timeline"]').click();
  await expect(page.locator('.timeline-year')).toHaveText(['2026', '2025']);
  await search.fill('春天');
  await expect(page.locator('.timeline-item-title')).toHaveText('春天的片尾曲');
  await search.press('Escape');
  await expect(page.locator('.timeline-item-title')).toHaveCount(2);
  await expect(page.locator('#contentPanel')).toBeVisible();
});

test('只保存公开文章编号，刷新后仍可从阅读窗口取消收藏', async ({ page }) => {
  const save = page.locator('.save-article').first();
  await save.click();
  await expect(save).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#articleModal')).toBeHidden();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('articleBookmarks'))).toBe('["41"]');
  await page.reload();
  const saved = page.locator('#viewToggle [data-view="saved"]');
  await expect(save).toHaveAttribute('aria-pressed', 'true');
  await saved.click();
  const title = page.locator('.article-title');
  await expect(title).toHaveText('夏日随笔');
  await title.press('Enter');
  await expect(page.locator('#readerSave')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#readerSave').click();
  await page.locator('#btnArticleModalClose').click();
  await expect(saved).toBeFocused();
  await expect(page.locator('#articleGrid')).toContainText('还没有收藏文章');
  await page.locator('.reset-articles').click();
  await expect(title).toHaveCount(2);
  await expect(save).toHaveAttribute('aria-pressed', 'false');
});

test('窄屏调整字号保留进度，打开和关闭音乐后保留筛选', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 650 });
  const search = page.locator('#articleSearch');
  await search.fill('夏日');
  await page.locator('.article-title').click();
  const reader = page.locator('#articleModal .modal');
  await reader.evaluate(el => { el.scrollTop = (el.scrollHeight - el.clientHeight) / 2; });
  await expect(page.locator('#readerPercent')).toHaveText('50%');
  await page.locator('#readerSize').click();
  await expect(reader).toHaveAttribute('data-size', '1');
  await expect(page.locator('#readerPercent')).toHaveText('50%');
  await reader.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(page.locator('#readerPercent')).toHaveText('100%');
  await page.locator('#btnArticleModalClose').click();
  await page.locator('#btnBgm').click();
  await expect(page.locator('#bgmModal')).toBeVisible();
  await page.locator('#btnBgmModalClose').click();
  await expect(page.locator('#btnBgm')).toBeFocused();
  await expect(page.locator('#contentPanel.open')).toBeVisible();
  await expect(search).toHaveValue('夏日');
  await page.reload();
  await page.locator('.article-title').first().click();
  await expect(reader).toHaveAttribute('data-size', '1');
  await expect(page.locator('#readerPercent')).toHaveText('0%');
});

import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

const items = [
  { title: '夏日短片', source: 'Bilibili', date: '2026-07-01', summary: '制作花絮' },
  { title: '夏季动画 ⭐89%', source: 'AniList', date: '2026-07-02', summary: '七月开播', url: 'https://example.org/summer' },
  { title: '春季动画', source: 'AniList', content: '四月开播' },
];

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  await page.route('**/data/anime-news.json', route => route.fulfill({ json: items }));
});

test('搜索标题、摘要、正文和来源，筛选后打开正确详情并恢复焦点', async ({ page }) => {
  await page.goto('/index.html#news');
  const group = page.getByRole('group', { name: '按来源筛选' });
  const source = group.getByRole('button', { name: 'AniList' });
  await expect(page.locator('.news-card-meta').first()).toContainText('采集 2026-07-01');
  await source.click();
  await expect(source).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#newsHeaderDate')).toContainText('2 条');
  const search = page.locator('#newsSearch');
  const title = page.locator('.news-card-open');
  await search.fill('四月');
  await expect(title).toHaveText('春季动画');
  await search.fill('ＡＮＩｌｉｓｔ 夏季 七月');
  await expect(title).toHaveText('夏季动画');
  await expect(page.locator('.news-card-meta time')).toHaveText('2026-07-02');
  await expect(page.locator('.news-card-meta')).toContainText('开播参考 2026-07-02');
  await expect(page.locator('.news-score')).toHaveText('评分 89%');
  await title.click();
  await expect(page.locator('#articleModalTitle')).toHaveText('夏季动画');
  await expect(page.locator('#articleModalMeta')).toContainText('开播参考 2026-07-02');
  await expect(page.locator('#readerSave')).toBeHidden();
  await expect(page.locator('#articleModalContent')).toHaveText('七月开播');
  await expect(page.locator('#articleModal a')).toHaveAttribute('href', items[1].url);
  await page.locator('#btnArticleModalClose').click();
  await expect(title).toBeFocused();
  await expect(source).toHaveAttribute('aria-pressed', 'true');
  await expect(search).toHaveValue('ＡＮＩｌｉｓｔ 夏季 七月');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(title).toHaveCount(2);
  await search.fill('花絮');
  await expect(page.locator('#newsHeaderDate')).toContainText('0 条');
  await page.getByRole('button', { name: '清除筛选', exact: true }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(title).toHaveCount(3);
  await expect(group.getByRole('button', { name: '全部' })).toHaveAttribute('aria-pressed', 'true');
});

test('刷新失败保留筛选列表，来源移除后解除失效筛选并保留关键词', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/index.html#news');
  await page.locator('.news-filter', { hasText: 'AniList' }).click();
  await page.locator('#newsSearch').fill('夏');
  const status = page.locator('#newsSyncStatus');
  const refresh = page.locator('#btnNewsRefresh');
  const title = page.locator('.news-card-open');
  await expect(title).toHaveText('夏季动画');
  const gate = Promise.withResolvers();
  await page.route('**/data/anime-news.json', async route => {
    await gate.promise;
    await route.abort();
  });
  await refresh.click();
  try {
    await expect(status).toHaveAttribute('data-state', 'loading');
    await expect(refresh).toBeDisabled();
  } finally {
    gate.resolve();
  }
  await expect(status).toHaveAttribute('data-state', 'error');
  await expect(status).toContainText('保留');
  await expect(title).toHaveText('夏季动画');
  await page.route('**/data/anime-news.json', route => route.fulfill({ json: [items[0]] }));
  await refresh.click();
  await expect(title).toHaveText('夏日短片');
  await expect(page.locator('.news-filters')).toBeHidden();
  await expect(page.locator('#newsSearch')).toHaveValue('夏');
  await expect(refresh).toBeEnabled();
  await expect(status).toHaveAttribute('data-state', 'partial');
});

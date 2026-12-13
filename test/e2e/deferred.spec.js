import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

// 由页面请求的脚本提供本地替身。SDK 下载和角色核实可以独立完成。
function installSDK(signedIn) {
  const user = signedIn ? { id: 'test-user' } : null;
  window.loginAttempts = 0;
  window.supabase = { createClient: () => ({
    auth: {
      onAuthStateChange() {},
      getSession: async () => ({ data: { session: user ? { user } : null } }),
      getUser: async () => ({ data: { user } }),
      async signInWithPassword() {
        window.loginAttempts++;
        return { error: { message: 'Invalid login credentials' } };
      },
    },
    from(table) {
      const data = table === 'comments'
        ? [{ id: 7, author_name: '读者', content: '已连接的留言', published: true }] : [];
      const query = Promise.resolve(table === 'comments' && window.simulateCommentsError
        ? { error: { message: 'offline' } } : { data });
      for (const method of ['select', 'eq', 'is', 'limit', 'order']) query[method] = () => query;
      if (table === 'admins') query.maybeSingle = () => new Promise(resolve => {
        window.confirmTestRole = () => resolve({ data: { user_id: user.id } });
      });
      return query;
    },
  }) };
}

async function mockSite(page, baseURL, signedIn = false) {
  const sdk = Promise.withResolvers();
  const modules = [];
  const origin = new URL(baseURL).origin;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) {
      if (url.pathname.endsWith('/data/articles.json')) {
        return route.fulfill({ json: [{ id: 1, title: '本地文章', content: '无需等待连接', public: true }] });
      }
      const match = url.pathname.match(/\/js\/(cloud|admin|comments)\.js$/);
      if (match) modules.push(match[1]);
      return route.continue();
    }
    if (url.hostname !== 'cdn.jsdelivr.net' || !url.pathname.endsWith('/supabase.js')) return route.abort();
    await sdk.promise;
    return route.fulfill({ contentType: 'application/javascript', body: '(' + installSDK + ')(' + signedIn + ')' });
  });
  return { modules, connect: sdk.resolve };
}

test('慢 SDK 不阻塞分享阅读，访客只按需加载留言与文件', async ({ page, baseURL }) => {
  const { modules, connect } = await mockSite(page, baseURL);
  await page.goto('/index.html#article/1', { waitUntil: 'domcontentloaded' });
  try {
    await expect(page.locator('#articleModalContent')).toContainText('无需等待连接');
    expect(modules).toEqual([]);
    await page.locator('#btnArticleModalClose').click();
    await page.locator('.side-nav-item[data-section="comments"]').click();
    await expect(page.locator('#commentsList')).toContainText('离线');
    expect(modules).toEqual(['comments']);
  } finally {
    connect();
  }
  await expect(page.locator('.comment-content')).toHaveText('已连接的留言');
  await page.locator('.side-nav-item[data-section="cloud"]').click();
  await expect(page.locator('#fileList')).toContainText('请登录');
  expect(modules).toEqual(['comments', 'cloud']);
});

test('恢复已有会话后补载留言，管理员入口核实后才可见，点击才加载', async ({ page, baseURL }) => {
  const { modules, connect } = await mockSite(page, baseURL, true);
  await page.goto('/index.html#comments', { waitUntil: 'domcontentloaded' });
  try {
    await expect(page.locator('#commentsList .comment-empty')).toBeVisible();
  } finally {
    connect();
  }
  await page.waitForFunction(() => typeof window.confirmTestRole === 'function', null, { timeout: 5000 });
  const admin = page.locator('.side-nav-item[data-section="admin"]');
  await expect(admin).toBeHidden();
  await page.evaluate(() => window.switchSection('admin'));
  await expect(page.locator('#sec-admin')).toBeHidden();
  await page.evaluate(() => window.confirmTestRole());
  await expect(admin).toBeVisible();
  expect(modules).toEqual(['comments']);
  await expect(page.locator('.comment-content')).toHaveText('已连接的留言');
  await admin.click();
  await expect(page.locator('#adminArticleList')).toContainText('还没有文章');
  expect(modules).toEqual(['comments', 'admin']);
});

test('网络恢复后原地重试，不清空未发送的留言', async ({ page, baseURL }) => {
  const { connect } = await mockSite(page, baseURL);
  await page.addInitScript(() => { window.simulateCommentsError = true; });
  connect();
  await page.goto('/index.html#comments');
  await expect(page.locator('#commentsList')).toContainText('加载失败');
  await page.locator('#commentInput').fill('准备发送的留言');
  await page.evaluate(() => { window.simulateCommentsError = false; });
  await page.getByRole('button', { name: '重新加载留言' }).click();
  await expect(page.locator('.comment-content')).toHaveText('已连接的留言');
  await expect(page.locator('#commentInput')).toHaveValue('准备发送的留言');
  await expect(page.locator('[data-retry-comments]')).toHaveCount(0);
});

test('密码框回车仅提交一次且不会跳离登录页', async ({ page, baseURL }) => {
  const { connect } = await mockSite(page, baseURL);
  connect();
  await page.goto('/index.html#auth');
  await page.locator('#loginEmail').fill('reader@example.org');
  const password = page.locator('#loginPassword');
  await password.fill('test-only');
  await password.press('Enter');
  await expect(page.locator('#loginError')).toContainText('邮箱或密码错误');
  await expect(page).toHaveURL(/#auth$/);
  expect(await page.evaluate(() => window.loginAttempts)).toBe(1);
});

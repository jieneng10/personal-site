/**
 * ==================== 评论系统 — ES Module ====================
 *
 * 【它做什么】
 *   留言板 / 文章评论区。支持：
 *     - 游客匿名评论（需管理员审核）
 *     - 登录用户直接发布（自动通过）
 *     - 回复嵌套（两级：顶级 + 回复）
 *     - 管理员审核 / 删除
 *
 * 【数据流】
 *   游客提交 → Supabase (published=false) → 管理员面板审核 → published=true → 所有人可见
 *   登录提交 → Supabase (published=true) → 立刻可见
 *
 * 【依赖】
 *   import { sb, escHtml, showToast, getCachedUser } from './supabase.mjs'
 *   import { on } from './event-bus.mjs'
 */
import { sb, escHtml, showToast, getCachedUser } from './supabase.mjs';
import { on } from './event-bus.mjs';
import { tSync } from './i18n.js';

// ═══════════════════════════════════════════════════════════
// 状态
// ═══════════════════════════════════════════════════════════

/** 当前评论列表（内存缓存） */
let _comments = [];

/** 当前上下文：null = 留言板首页，数字 = 某篇文章的评论区 */
let _articleId = null;

/** 回复某条评论时，parentId 被设置 */
let _replyTo = null;

/** 是否正在加载 */
let _loading = false;
let _commentsLoaded = false;

// ═══════════════════════════════════════════════════════════
// API：从 Supabase 拉取评论
// ═══════════════════════════════════════════════════════════

/**
 * 拉取已发布的评论（含嵌套回复）
 *
 * @param {number|null} articleId - 文章 ID，null = 留言板
 * @returns {Promise<Array>} 评论数组（树形结构）
 */
async function fetchComments(articleId) {
  if (!sb) throw new Error('评论服务不可用');

  const query = sb
    .from('comments')
    .select('*')
    .eq('published', true)
    .order('created_at', { ascending: false });

  if (articleId) {
    query.eq('article_id', articleId);
  } else {
    query.is('article_id', null); // 留言板：article_id IS NULL
  }

  if (typeof query.abortSignal === 'function' && window.AbortSignal?.timeout) {
    query.abortSignal(window.AbortSignal.timeout(10000));
  }
  const { data, error } = await query;
  if (error) throw error;
  if (!Array.isArray(data)) throw new Error('评论服务未返回数据');

  // 构建树形：顶级评论 + 子评论
  const roots = [];
  const map = {};
  for (const c of data) {
    c.replies = [];
    map[c.id] = c;
  }
  for (const c of data) {
    if (c.parent_id && map[c.parent_id]) {
      map[c.parent_id].replies.push(c);
    } else {
      roots.push(c);
    }
  }
  return roots;
}

// ═══════════════════════════════════════════════════════════
// API：提交评论
// ═══════════════════════════════════════════════════════════

/**
 * 提交一条新评论
 *
 * @param {string} content   - 评论正文（1-2000 字）
 * @param {number|null} articleId - 文章 ID
 * @param {number|null} parentId  - 回复哪条评论
 * @returns {Promise<boolean>} 是否成功
 */
async function submitComment(content, articleId, parentId) {
  // 离线/未初始化时仍可填写，但提交时需要网络
  if (!sb) {
    showToast(tSync('comments.offline'), 'warn');
    return false;
  }
  if (!content || !content.trim()) {
    showToast(tSync('comments.emptyContent'), 'warn');
    return false;
  }
  if (content.length > 2000) {
    showToast(tSync('comments.tooLong'), 'warn');
    return false;
  }

  try {
    const user = await getCachedUser();
    const isLoggedIn = !!user;

    const row = {
      article_id: articleId || null,
      parent_id:  parentId  || null,
      author_name: isLoggedIn ? (user.user_metadata?.nickname || '用户') : '匿名',
      content:     content.trim(),
      published:   isLoggedIn, // 登录用户自动通过
    };
    if (isLoggedIn) row.user_id = user.id;

    const { error } = await sb.from('comments').insert(row);
    if (error) throw error;

    showToast(
      isLoggedIn ? tSync('comments.published') : tSync('comments.pendingReview'),
      'success'
    );
    return true;
  } catch (e) {
    console.warn('[comments] 提交评论失败:', e);
    showToast(tSync('comments.submitFailed'), 'error');
    return false;
  }
}

/**
 * 管理员删除评论
 *
 * @param {number} id - 评论 ID
 */
async function deleteComment(id) {
  if (window._isAdmin !== true) return;
  if (!confirm(tSync('comments.confirmDelete'))) return;
  if (!sb) { showToast(tSync('comments.deleteFailed'), 'error'); return; }
  try {
    const { data, error } = await sb.from('comments').delete().eq('id', id).select('id');
    if (error || !data || data.length !== 1) throw error || new Error('评论未删除');
    showToast(tSync('comments.deleted'), 'success');
    await renderComments();
  } catch (e) {
    console.warn('[comments] 删除评论失败:', e);
    showToast(tSync('comments.deleteFailed'), 'error');
  }
}

// ═══════════════════════════════════════════════════════════
// UI 渲染
// ═══════════════════════════════════════════════════════════

/**
 * 渲染一条评论（递归渲染回复）
 *
 * @param {object}  comment - 评论对象
 * @param {number}  depth   - 嵌套深度（0 = 顶级，1 = 回复）
 * @param {boolean} isAdmin - 当前用户是否为管理员
 * @returns {string} HTML
 */
function renderCommentHTML(comment, depth, isAdmin) {
  const date = (comment.created_at || '').slice(0, 10);
  const time = (comment.created_at || '').slice(11, 16);
  const indent = depth > 0 ? ' style="margin-left:32px;border-left:2px solid rgba(180,140,220,0.15);padding-left:14px;"' : '';

  const replyBtn = !depth
    ? `<button class="comment-reply-btn" data-reply-to="${comment.id}" title="回复">↩</button>`
    : '';

  const deleteBtn = isAdmin
    ? `<button class="comment-del-btn" data-delete-comment="${comment.id}" title="删除">✕</button>`
    : '';

  const pendingBadge = !comment.published
    ? '<span class="comment-pending-badge">待审核</span>'
    : '';

  let html =
    `<div class="comment-item"${indent} data-comment-id="${comment.id}">` +
      `<div class="comment-meta">` +
        `<span class="comment-author">${escHtml(comment.author_name)}</span>` +
        `<span class="comment-date">${date} ${time}</span>` +
        pendingBadge +
      `</div>` +
      `<div class="comment-content">${escHtml(comment.content)}</div>` +
      `<div class="comment-actions">${replyBtn}${deleteBtn}</div>` +
    `</div>`;

  // 渲染子回复
  if (comment.replies && comment.replies.length) {
    for (const reply of comment.replies) {
      html += renderCommentHTML(reply, depth + 1, isAdmin);
    }
  }
  return html;
}

/**
 * 渲染评论区完整 UI
 */
function renderLoadedComments(container) {
  if (!_commentsLoaded) return;
  if (!_comments.length) {
    container.innerHTML = '<div class="comment-empty">' + tSync('comments.empty') + '</div>';
    return;
  }
  const isAdmin = window._isAdmin === true;
  container.innerHTML = _comments.map(c => renderCommentHTML(c, 0, isAdmin)).join('');
}

async function renderComments() {
  const container = document.getElementById('commentsList');
  if (!container) return;

  if (_loading) return;
  _loading = true;
  container.innerHTML = '<div class="comment-loading">' + tSync('comments.loading') + '</div>';

  try {
    _comments = await fetchComments(_articleId);
    _commentsLoaded = true;
  } catch (e) {
    _comments = [];
    _commentsLoaded = false;
    console.warn('[comments] 加载评论失败:', e);
    container.innerHTML = '<div class="comment-empty" role="status">' +
      tSync(!sb ? 'comments.offline' : 'comments.loadFailed') +
      '<button type="button" data-retry-comments>' + tSync('comments.retry') + '</button></div>';
    _loading = false;
    return;
  }
  _loading = false;
  renderLoadedComments(container);
}

// ═══════════════════════════════════════════════════════════
// 事件绑定
// ═══════════════════════════════════════════════════════════

function bindCommentsEvents() {
  const form = document.getElementById('commentForm');
  if (!form) return;

  // 提交表单
  form.addEventListener('submit', async function(e) {
    e.preventDefault();
    const textarea = document.getElementById('commentInput');
    if (!textarea) return;
    const button = form.querySelector('button[type="submit"]');
    if (button?.disabled) return;
    const text = textarea.value;
    if (button) button.disabled = true;
    try {
      if (await submitComment(text, _articleId, _replyTo)) {
        if (textarea.value === text) textarea.value = '';
        _replyTo = null;
        updateReplyIndicator();
        renderComments();
      }
    } finally {
      if (button) button.disabled = false;
    }
  });

  // 评论区事件委托
  const list = document.getElementById('commentsList');
  if (list) {
    list.addEventListener('click', async function(e) {
      if (e.target.closest('[data-retry-comments]')) {
        await renderComments();
        return;
      }
      // 回复按钮
      const replyBtn = e.target.closest('[data-reply-to]');
      if (replyBtn) {
        _replyTo = parseInt(replyBtn.dataset.replyTo);
        updateReplyIndicator();
        document.getElementById('commentInput')?.focus();
        return;
      }
      // 删除按钮（管理员）
      const delBtn = e.target.closest('[data-delete-comment]');
      if (delBtn) {
        if (window._isAdmin !== true) return;
        await deleteComment(parseInt(delBtn.dataset.deleteComment));
      }
    });
  }
}

/** 更新回复提示条 */
function updateReplyIndicator() {
  const el = document.getElementById('replyIndicator');
  if (!el) return;
  if (!_replyTo) {
    el.style.display = 'none';
    return;
  }
  const parent = _comments.find(c => c.id === _replyTo) || {};
  el.innerHTML = `↩ 回复 <strong>${escHtml(parent.author_name || '')}</strong> <button id="cancelReply" style="margin-left:8px;cursor:pointer;background:none;border:none;color:var(--accent);">取消</button>`;
  el.style.display = '';
  document.getElementById('cancelReply')?.addEventListener('click', function() {
    _replyTo = null;
    updateReplyIndicator();
  });
}

// ═══════════════════════════════════════════════════════════
// 初始化
// ═══════════════════════════════════════════════════════════

/**
 * 初始化评论模块
 *
 * @param {number|null} [articleId] - 文章 ID，null 为留言板首页
 * @returns {Promise<void>}
 */
export async function initComments(articleId) {
  _articleId = articleId || null;
  _replyTo = null;
  _commentsLoaded = false;
  bindCommentsEvents();
  updateReplyIndicator();
  await renderComments();
}

// 首次打开时由入口初始化，后续登录刷新内容。
// 登录成功时自动刷新评论
on('auth:login', function() {
  renderComments();
});

function syncCommentPermissions() {
  const container = document.getElementById('commentsList');
  if (container && !_loading) renderLoadedComments(container);
}
on('auth:role', syncCommentPermissions);
on('auth:logout', syncCommentPermissions);

// 暴露到 window（admin.js 可能需要刷新审核状态）
window._renderComments = renderComments;
window._initComments = initComments;

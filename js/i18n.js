/**
 * i18n.js — 国际化支持模块 (ESM)
 *
 * 【它做什么】
 *   从 data/i18n/zh-CN.json 加载中文字符串映射表，
 *   导出 t(key) 函数供其他模块使用。
 *
 * 【设计原则】
 *   - 扁平 dot-notation key 结构 (如 "nav.home" → "🏠 首页")
 *   - t(key) 在找到翻译时返回中文字符串，未找到时返回 key 本身作为 fallback
 *   - 支持插值：t('cloud.fileSizeLimit', { name: 'myfile.zip' })
 *     字符串中的 {name} 会被替换为传入的值
 *
 * 【使用方式】
 *   import { t } from './i18n.js';
 *   t('nav.home');  // "🏠 首页"
 *   t('unknown.key');  // "unknown.key" (fallback)
 *   t('cloud.fileSizeLimit', { name: 'myfile.zip' });  // 插值
 */

/** @type {Record<string, string> | null} */
let _translations = null;
// 慢网直达某一栏目时，先用本地提示，避免把翻译键名显示给访客。
const initialText = {
  'comments.offline': '离线模式不可用，请连接网络后重试',
  'comments.retry': '重新加载留言',
  'comments.loading': '正在加载留言…',
  'comments.loadFailed': '留言加载失败，请稍后重试',
  'comments.empty': '还没有评论，来说两句吧',
  'cloud.emptyLogin': '请登录后使用云端文件',
  'cloud.emptyNoFiles': '还没有文件，上传一些吧',
  'cloud.loadFailed': '文件加载失败，请检查网络',
  'auth.fillEmailPassword': '请填写邮箱和密码',
  'auth.serviceDown': '登录服务暂时不可用，请稍后重试',
  'auth.loginFailed': '邮箱或密码错误',
  'auth.loginLoading': '正在登录…',
  'bpm.loading': '加载中…',
  'bpm.buffering': '缓冲中…',
};
let initializing = false;

/**
 * 加载语言包
 * @returns {Promise<Record<string, string>>}
 */
async function _load() {
  if (_translations) return _translations;
  try {
    const resp = await fetch('data/i18n/zh-CN.json');
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    _translations = await resp.json();
    return _translations;
  } catch (e) {
    console.warn('[i18n] 无法加载语言包，使用 key 作为 fallback:', e.message);
    _translations = {};
    return _translations;
  }
}

/**
 * 获取翻译字符串
 *
 * @param {string} key — 翻译键 (如 "nav.home")
 * @param {Record<string, string|number>} [params] — 可选插值参数
 * @returns {Promise<string>} 翻译后的字符串
 *
 * @example
 *   await t('nav.home');  // "🏠 首页"
 *   await t('cloud.fileSizeLimit', { name: 'myfile.zip' });
 *   // "文件 myfile.zip 超过 50MB 限制"
 */
export async function t(key, params) {
  const dict = await _load();
  let value = dict[key] !== undefined ? dict[key] : key;

  if (params) {
    for (const [k, v] of Object.entries(params)) {
      value = value.replace(new RegExp('\\{' + k + '\\}', 'g'), String(v));
    }
  }

  return value;
}

/**
 * 同步版本：直接从已加载的缓存中取，若未加载则返回 key
 * 适用于不能使用 await 的场景（如 innerHTML 赋值表达式）
 *
 * @param {string} key
 * @param {Record<string, string|number>} [params]
 * @returns {string}
 */
export function tSync(key, params) {
  let value = _translations?.[key] ?? (initializing ? initialText[key] : null) ?? key;

  if (params) {
    for (const [k, v] of Object.entries(params)) {
      value = value.replace(new RegExp('\\{' + k + '\\}', 'g'), String(v));
    }
  }

  return value;
}

/**
 * 预加载语言包（可在页面初始化时调用，避免首次 t() 的异步延迟）
 * @returns {Promise<void>}
 */
export async function initI18n() {
  initializing = true;
  await _load();
}

// Backward-compat: 让 IIFE 模块通过 window.initI18n() 调用
window.i18n = { t, tSync, init: initI18n };
window.initI18n = initI18n;
window.I18n = { t, tSync, init: initI18n };

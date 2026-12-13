// 首页只使用文章模块已经筛选、排好序的公开数据，搜索和标签不改变推荐。
function part(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function readingLink(article, featured) {
  const link = part('button', featured ? 'reading-feature' : 'reading-row', '');
  link.type = 'button';
  link.addEventListener('click', () => window.openArticleDetail(article.id, link));
  const title = part('strong', 'reading-title', article.title);
  const date = part('time', 'reading-date', article.date?.replaceAll('-', '.') || '');
  if (article.date) date.dateTime = article.date;
  const spoiler = article.spoiler ? part('span', 'reading-spoiler', '含剧透') : null;
  if (featured) {
    const label = part('span', 'reading-label', article.recommended ? '精选文章' : '最新文章');
    if (spoiler) label.append(spoiler);
    link.append(label, title);
    const foot = part('span', 'reading-foot', '阅读全文');
    foot.append(part('span', 'arrow', '→'));
    link.append(foot);
  } else {
    const caption = part('span', 'reading-caption', '');
    caption.append(date);
    if (spoiler) caption.append(spoiler);
    link.append(title, caption, part('span', 'arrow', '›'));
  }
  return link;
}

window.renderHomeReading = function(articles) {
  const feature = document.getElementById('homeFeature');
  const recent = document.getElementById('homeRecent');
  const heading = document.getElementById('recentHeading');
  const visible = articles.filter(a => a.public === true && a.title);
  const pick = visible.find(a => a.recommended) || visible[0];
  const rest = visible.filter(a => a !== pick).slice(0, 3);
  feature.replaceChildren();
  recent.replaceChildren();
  if (pick) {
    feature.append(readingLink(pick, true));
  } else {
    feature.append(part('p', 'reading-empty', '暂时没有可展示的公开文章。'));
  }
  heading.textContent = rest.length ? '最近更新' : '文章';
  recent.append(...rest.map(a => readingLink(a, false)));
  document.getElementById('homeReading').removeAttribute('aria-busy');
};

import { readFileSync } from 'node:fs';
import { test, expect } from 'vitest';

test('published fallback data never contains private drafts', () => {
  const articles = JSON.parse(readFileSync(new URL('../data/articles.json', import.meta.url), 'utf8'));
  expect(articles.length).toBeGreaterThan(0);
  expect(articles.every(article => article.public === true)).toBe(true);
});

test('RSS 与公开文章的链接、标题、摘要、分类及首发日期同步', () => {
  const articles = JSON.parse(readFileSync(new URL('../data/articles.json', import.meta.url), 'utf8'));
  const xml = readFileSync(new URL('../feed.xml', import.meta.url), 'utf8');
  const feed = new DOMParser().parseFromString(xml, 'application/xml');
  expect(feed.querySelector('parsererror')).toBeNull();
  const items = [...feed.querySelectorAll('channel > item')];
  expect(items).toHaveLength(articles.length);
  expect(new Set(articles.map(row => row.id)).size).toBe(articles.length);
  for (const article of articles) {
    const item = items.find(row => new URL(row.querySelector('link').textContent).hash === '#article/' + article.id);
    expect(item, article.title).toBeDefined();
    expect(item.querySelector('title').textContent).toBe(article.title);
    expect(item.querySelector('description').textContent).toBe(article.excerpt);
    expect([...item.querySelectorAll('category')].map(el => el.textContent)).toEqual(article.tags);
    const pubDate = item.querySelector('pubDate').textContent;
    expect(Date.parse(pubDate)).toBe(Date.parse(article.date + 'T00:00:00+08:00'));
    expect(pubDate.slice(0, 3)).toBe(new Date(article.date).toUTCString().slice(0, 3));
  }
});

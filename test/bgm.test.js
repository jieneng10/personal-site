import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { expect, test } from 'vitest';

const folder = new URL('../static/bgm/', import.meta.url);
const songs = readdirSync(folder).filter(name => name.endsWith('.mp3'));

test.each(songs)('%s 同时保留原曲和体积更小的流畅版', name => {
  const source = statSync(new URL(name, folder)).size;
  const stream = statSync(new URL('stream/' + name, folder)).size;
  const lite = new URL('lite/' + name.replace(/\.mp3$/, '.m4a'), folder);
  expect(stream).toBeGreaterThan(0);
  expect(stream).toBeLessThan(source);
  expect(statSync(lite).size).toBeLessThan(stream);
  const fd = openSync(lite, 'r');
  try {
    const head = Buffer.alloc(65536);
    expect(readSync(fd, head, 0, head.length, 0)).toBe(head.length);
    expect(head.indexOf('moov')).toBeGreaterThan(0);
    expect(head.indexOf('moov')).toBeLessThan(head.indexOf('mdat'));
  } finally {
    closeSync(fd);
  }
});

// 内置 MP3 以 Range 流式播放。过大的 ID3v2 封面曾导致浏览器为探测格式先下载数 MB。
test.each(songs.flatMap(name => [name, 'stream/' + name]))('%s 的首个音频帧靠近文件开头', name => {
  const fd = openSync(new URL(name, folder), 'r');
  try {
    const head = Buffer.alloc(10);
    expect(readSync(fd, head, 0, head.length, 0)).toBe(head.length);
    if (head.toString('ascii', 0, 3) !== 'ID3') return;
    const length = head.subarray(6, 10).reduce((size, value) => size * 128 + value, 0);
    expect(length, '请移除大尺寸内嵌封面，保留曲名、作者等文字标签').toBeLessThan(16 * 1024);
  } finally {
    closeSync(fd);
  }
});

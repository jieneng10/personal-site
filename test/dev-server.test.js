import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createSiteServer } = require('../scripts/dev-server.js');

describe('local preview public-file boundary', () => {
  it('serves the last audio segment up to EOF and rejects starts beyond it', async () => {
    const server = createSiteServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}/static/bgm/desir.mp3`;
      const size = Number((await fetch(url, { method: 'HEAD' })).headers.get('content-length'));
      for (const range of [`bytes=${size - 17}-${size + 1000}`, 'bytes=-17']) {
        const response = await fetch(url, { headers: { range } });
        expect(response.status).toBe(206);
        expect(response.headers.get('content-range')).toBe(`bytes ${size - 17}-${size - 1}/${size}`);
        expect((await response.arrayBuffer()).byteLength).toBe(17);
      }
      expect((await fetch(url, { headers: { range: `bytes=${size}-` } })).status).toBe(416);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('serves site files but blocks private drafts and project sources', async () => {
    const server = createSiteServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      for (const file of ['/', '/index.html', '/data/articles.json', '/js/main.js']) {
        expect((await fetch(origin + file)).status).toBe(200);
      }
      for (const file of ['/.private/articles.json', '/%2eprivate/articles.json', '/.git/config', '/scripts/build.js', '/README.md', '/node_modules/vitest/package.json']) {
        expect((await fetch(origin + file)).status).toBe(404);
      }
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

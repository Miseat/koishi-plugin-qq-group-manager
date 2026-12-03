import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  shouldWebSearch,
  buildSearchQuery,
  formatWebSearchSection,
  fetchWebSearch,
  extractUrls,
  fetchWebPage,
} = require('../lib/ai/websearch.js');

test('user URLs are extracted and direct page fetch is supported', async () => {
  assert.deepEqual(extractUrls('请看看 https://example.test/article。'), ['https://example.test/article']);
  assert.equal((await fetchWebPage({ url: 'http://127.0.0.1/x', timeoutMs: 1000 }, async () => ({ ok: true }))).reason, 'blocked-host');
  const out = await fetchWebPage({ url: 'https://example.test/article', timeoutMs: 1000, maxChars: 100 }, async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/html; charset=utf-8' },
    text: async () => '<html><title>Example</title><script>bad()</script><p>Hello world</p></html>',
  }));
  assert.equal(out.ok, true);
  assert.match(out.section, /Example/);
  assert.match(out.section, /Hello world/);
  assert.doesNotMatch(out.section, /bad\(\)/);
});

test('generic page access follows safe redirects and rejects unsafe/large responses', async () => {
  const calls = [];
  const redirected = await fetchWebPage({ url: 'https://example.test/start', timeoutMs: 1000, maxChars: 100 }, async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/start')) return { ok: false, status: 302, headers: { get: (name) => name === 'location' ? '/article' : '' } };
    return { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => '<main><h1>Article</h1><p>Readable content</p></main>' };
  });
  assert.equal(redirected.ok, true);
  assert.equal(calls.length, 2);
  assert.match(redirected.section, /Readable content/);
  assert.equal((await fetchWebPage({ url: 'https://example.test/a', timeoutMs: 1000 }, async () => ({ ok: false, status: 302, headers: { get: () => 'http://127.0.0.1/' } }))).reason, 'blocked-redirect');
  assert.equal((await fetchWebPage({ url: 'https://example.test/a', timeoutMs: 1000, maxChars: 500 }, async () => ({ ok: true, status: 200, headers: { get: (name) => name === 'content-length' ? '999999' : 'text/html' }, text: async () => 'x' }))).reason, 'page-too-large');
});

test('明显问题才触发搜索', () => {
  assert.equal(shouldWebSearch('搜一下今天的新闻'), true);
  assert.equal(shouldWebSearch('这人是谁'), true);
  assert.equal(shouldWebSearch('今天好累'), false);
  assert.equal(shouldWebSearch('在吗？'), false);
  assert.equal(shouldWebSearch('今天有什么新闻'), true);
});

test('off/always 模式', () => {
  assert.equal(shouldWebSearch('今天好累', 'off'), false);
  assert.equal(shouldWebSearch('今天好累', 'always'), true);
});

test('query 去掉搜索前缀并截断', () => {
  const q = buildSearchQuery('搜一下今天的新闻');
  assert.match(q, /^今天的新闻/);
  assert.match(q, /after:\d{4}-\d{2}-\d{2}$/);
  assert.equal(buildSearchQuery('@bot 查一下 DeepSeek 最新消息').length <= 128, true);
});

test('去掉 @、取问题分句，并给“今天”加时间过滤', () => {
  const q = buildSearchQuery('@你 现在是几点几分，今天的大事件是什么');
  assert.doesNotMatch(q, /@你/);
  assert.match(q, /今天的大事件是什么/);
  assert.match(q, /after:\d{4}-\d{2}-\d{2}/);
});

test('问“会不会联网”不触发搜索', () => {
  assert.equal(shouldWebSearch('你就不会联网搜索吗'), false);
});

test('搜索结果格式化为带编号的资料段', () => {
  const section = formatWebSearchSection([
    { title: '标题一', url: 'https://a.test/1', summary: '摘要一', siteName: '站点一', date: '2026-10-23T00:00:00Z' },
    { title: '标题二', url: 'https://a.test/2', summary: '摘要二', siteName: '站点二', date: '' },
  ], 5, 1800);
  assert.match(section, /【联网搜索结果】/);
  assert.match(section, /\[1\] 标题一/);
  assert.match(section, /\[2\] 标题二/);
  assert.match(section, /https:\/\/a\.test\/1/);
});

test('Search API 成功返回结果', async () => {
  let seen;
  const fakeFetch = async (url, init) => {
    seen = { url, init };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        results: [{
          title: '测试标题',
          url: 'https://example.test/a',
          summary: '测试摘要',
          site_name: '测试站点',
          date: '2026-10-23T00:00:00Z',
        }],
      }),
    };
  };
  const out = await fetchWebSearch({
    query: '今天的新闻',
    apiKey: 'k',
    baseUrl: 'https://api.deepseek.com',
    maxResults: 3,
    timeoutMs: 1000,
  }, fakeFetch);
  assert.equal(out.ok, true);
  assert.match(out.section, /测试标题/);
  assert.match(seen.url, /\/v1\/tools\/search$/);
  assert.equal(JSON.parse(seen.init.body).count, 3);
});

test('404 时返回 ok:false，交给调用方回退', async () => {
  const fakeFetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
  const out = await fetchWebSearch({
    query: '今天新闻',
    apiKey: 'k',
    baseUrl: 'https://api.openai.com/v1',
    maxResults: 3,
    timeoutMs: 1000,
  }, fakeFetch);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'http-404');
});

test('没有 key 或没有结果都返回 ok:false', async () => {
  const noKey = await fetchWebSearch({
    query: 'q', apiKey: '', baseUrl: 'https://api.deepseek.com', maxResults: 3, timeoutMs: 1000,
  }, async () => ({ ok: true, status: 200, json: async () => ({ results: [] }) }));
  assert.equal(noKey.reason, 'no-key');

  const empty = await fetchWebSearch({
    query: 'q', apiKey: 'k', baseUrl: 'https://api.deepseek.com', maxResults: 3, timeoutMs: 1000,
  }, async () => ({ ok: true, status: 200, json: async () => ({ results: [] }) }));
  assert.equal(empty.reason, 'no-results');
});

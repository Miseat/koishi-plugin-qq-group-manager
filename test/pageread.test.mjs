import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  extractUrls,
  stripUrls,
  isExplicitUrlRequest,
  hasDeepReadIntent,
  clipByParagraph,
  formatPageSection,
  parseGitHubUrl,
  parseNpmUrl,
  readPage,
} = require('../lib/ai/pageread.js');

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

test('抽取链接：去重、去尾部标点、过滤内网', () => {
  const urls = extractUrls('看这个 https://github.com/o/r/issues/1，还有 https://github.com/o/r/issues/1#issuecomment-1');
  assert.equal(urls.length, 1);
  assert.match(urls[0], /github\.com\/o\/r\/issues\/1/);
  assert.deepEqual(extractUrls('http://127.0.0.1/a http://10.0.0.2/b http://192.168.1.1/c'), []);
  assert.equal(extractUrls('https://example.com/a)')[0], 'https://example.com/a');
});

test('stripUrls 去掉链接，方便判断意图', () => {
  assert.equal(stripUrls('看看这个 https://a.test/1 怎么样').includes('https://'), false);
});

test('明确给链接才精读，聊天顺手提到的不算', () => {
  assert.equal(isExplicitUrlRequest('https://github.com/o/r/issues/1'), true);
  assert.equal(isExplicitUrlRequest('看看这个 https://github.com/o/r/issues/1'), true);
  assert.equal(isExplicitUrlRequest('这个 issue 什么问题 https://github.com/o/r/issues/1'), true);
  assert.equal(isExplicitUrlRequest('我刚看到个 https://example.com 挺好笑的'), false);
  assert.equal(isExplicitUrlRequest('https://example.com', { atBot: true }), true);
});

test('“仔细查”才算深读，普通提问和图片不算', () => {
  assert.equal(hasDeepReadIntent('帮我仔细查一下这个项目'), true);
  assert.equal(hasDeepReadIntent('查清楚这个 issue 到底什么问题'), true);
  assert.equal(hasDeepReadIntent('仔细想想'), false);
  assert.equal(hasDeepReadIntent('看看这个图'), false);
  assert.equal(hasDeepReadIntent('今天天气怎么样'), false);
});

test('按段落截断并标注节选', () => {
  const raw = `${'第一段内容。'.repeat(80)}\n\n${'第二段内容。'.repeat(80)}`;
  const clipped = clipByParagraph(raw, 300);
  assert.equal(clipped.truncated, true);
  assert.match(clipped.text, /节选/);
  assert.equal(clipped.text.length < raw.length, true);
});

test('读取结果格式化为事实段，失败项明确标注', () => {
  const section = formatPageSection([
    { ok: true, title: '标题', url: 'https://a.test/1', kind: '网页', meta: '', content: '正文内容' },
    { ok: false, title: '', url: 'https://b.test/2', kind: '网页', meta: '', content: '', reason: 'http-403' },
  ], 4000);
  assert.match(section, /【用户要求查看的网页资料】/);
  assert.match(section, /https:\/\/a\.test\/1/);
  assert.match(section, /正文内容/);
  assert.match(section, /未能读取到正文/);
  assert.match(section, /http-403/);
});

test('解析 GitHub issue / PR / 仓库链接', () => {
  assert.equal(parseGitHubUrl('https://github.com/o/r/issues/12').kind, 'issue');
  assert.equal(parseGitHubUrl('https://github.com/o/r/issues/12').number, 12);
  assert.equal(parseGitHubUrl('https://github.com/o/r/pull/3').kind, 'pull');
  assert.equal(parseGitHubUrl('https://github.com/o/r').kind, 'repo');
  assert.equal(parseGitHubUrl('https://gitlab.com/o/r'), null);
  assert.equal(parseGitHubUrl('https://github.com/o/r/tree/main'), null);
});

test('解析 npm 包名，含 scoped 与版本', () => {
  assert.deepEqual(parseNpmUrl('https://www.npmjs.com/package/lodash'), { name: 'lodash', version: '' });
  assert.deepEqual(parseNpmUrl('https://www.npmjs.com/package/@scope/name'), { name: '@scope/name', version: '' });
  assert.deepEqual(parseNpmUrl('https://www.npmjs.com/package/lodash/v/4.17.21'), { name: 'lodash', version: '4.17.21' });
  assert.deepEqual(parseNpmUrl('https://www.npmjs.com/package/@scope/name/v/2.0.0'), { name: '@scope/name', version: '2.0.0' });
  assert.equal(parseNpmUrl('https://example.com/package/lodash'), null);
});

test('GitHub issue 走 API，正文和评论都能读到', async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/comments')) {
      return jsonResponse([{ user: { login: 'alice' }, created_at: '2026-01-02T00:00:00Z', body: '评论正文' }]);
    }
    return jsonResponse({
      title: '测试 issue',
      state: 'open',
      user: { login: 'bob' },
      created_at: '2026-01-01T00:00:00Z',
      body: '这是 issue 正文',
      comments: 1,
      labels: [{ name: 'bug' }],
    });
  };
  const doc = await readPage('https://github.com/o/r/issues/1', {
    apiKey: 'k', baseUrl: 'https://api.deepseek.com', timeoutMs: 1000, maxChars: 4000, fetchImpl: fakeFetch,
  });
  assert.equal(doc.ok, true);
  assert.match(doc.content, /这是 issue 正文/);
  assert.match(doc.content, /评论正文/);
  assert.equal(calls.some((url) => url.includes('api.github.com')), true);
});

test('npm 包走 registry，返回版本与 README', async () => {
  const fakeFetch = async (url) => {
    assert.match(String(url), /registry\.npmjs\.org/);
    return jsonResponse({
      name: 'demo',
      description: '示例包',
      'dist-tags': { latest: '1.2.3' },
      versions: { '1.2.3': { license: 'MIT' } },
      readme: '# Demo\n用法说明',
      maintainers: [{ name: 'alice' }],
    });
  };
  const doc = await readPage('https://www.npmjs.com/package/demo', {
    apiKey: 'k', baseUrl: 'https://api.deepseek.com', timeoutMs: 1000, maxChars: 4000, fetchImpl: fakeFetch,
  });
  assert.equal(doc.ok, true);
  assert.match(doc.content, /1\.2\.3/);
  assert.match(doc.content, /用法说明/);
});

test('普通网页走 DeepSeek Fetch', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url: String(url), body: init?.body });
    return jsonResponse({ title: '页面标题', content: '页面正文内容' });
  };
  const doc = await readPage('https://example.com/article', {
    apiKey: 'k', baseUrl: 'https://api.deepseek.com', timeoutMs: 1000, maxChars: 4000, fetchImpl: fakeFetch,
  });
  assert.equal(doc.ok, true);
  assert.match(doc.content, /页面正文内容/);
  assert.match(seen[0].url, /\/v1\/tools\/fetch$/);
});

test('读取失败返回 ok:false，不抛异常', async () => {
  const fakeFetch = async () => jsonResponse({}, 404);
  const doc = await readPage('https://example.com/missing', {
    apiKey: 'k', baseUrl: 'https://api.deepseek.com', timeoutMs: 1000, maxChars: 4000, fetchImpl: fakeFetch,
  });
  assert.equal(doc.ok, false);
  assert.equal(doc.reason, 'http-404');
});

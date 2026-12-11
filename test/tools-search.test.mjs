import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runToolLoop } = require('../lib/ai/tools/loop.js');
const {
  decodeBingUrl,
  parseBingHtml,
  parseDuckDuckGoLiteHtml,
  createWebSearchTool,
} = require('../lib/ai/tools/web-search.js');
const {
  selectRelevantChunks,
  readWebpageMulti,
  createReadWebpageTool,
} = require('../lib/ai/tools/read-webpage.js');

test('runToolLoop: 支持多轮 tool_calls、usage 累加与最终回答', async () => {
  let step = 0;
  const caller = async (req) => {
    step += 1;
    if (step === 1) {
      assert.ok(Array.isArray(req.tools) && req.tools.length === 1);
      return {
        ok: true,
        text: '',
        toolCalls: [{ id: 'c1', name: 'echo_tool', arguments: JSON.stringify({ q: 'koishi' }) }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      };
    }
    return {
      ok: true,
      text: '查到了：koishi 正常',
      usage: { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
    };
  };

  const res = await runToolLoop(caller, {
    system: 'sys',
    user: '查一下 koishi',
    tools: [{
      name: 'echo_tool',
      description: 'test',
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
      async execute(args) {
        return `结果:${args.q}`;
      },
    }],
    maxRounds: 3,
    deadlineMs: 5000,
  });

  assert.equal(res.ok, true);
  assert.equal(res.text, '查到了：koishi 正常');
  assert.equal(res.rounds, 2);
  assert.equal(res.traces.length, 1);
  assert.equal(res.traces[0].ok, true);
  assert.equal(res.usage.prompt_tokens, 250);
  assert.equal(res.usage.completion_tokens, 50);
  assert.equal(res.usage.total_tokens, 300);
});

test('web-search: Bing 重定向 URL 解码与 HTML 解析', () => {
  const realUrl = 'https://example.com/news/2026';
  const b64 = Buffer.from(realUrl, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const bingHref = `https://cn.bing.com/ck/a?u=a1${b64}&ntb=1`;
  assert.equal(decodeBingUrl(bingHref), realUrl);

  const html = `
    <li class="b_algo">
      <h2><a href="${bingHref}">示例新闻标题</a></h2>
      <div class="b_caption"><p>这是一条示例摘要内容。</p></div>
    </li>
  `;
  const rows = parseBingHtml(html, 5);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].url, realUrl);
  assert.equal(rows[0].title, '示例新闻标题');
  assert.match(rows[0].summary, /示例摘要/);
});

test('web-search: DuckDuckGo Lite 解析与多源降级', async () => {
  const ddgHtml = `
    <a class="result-link" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.org%2Fguide">文档指南</a>
    <td class="result-snippet">这是 DDG 摘要</td>
  `;
  const parsed = parseDuckDuckGoLiteHtml(ddgHtml, 5);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].url, 'https://docs.example.org/guide');

  const fakeFetch = async (url) => {
    if (String(url).includes('cn.bing.com')) return { ok: false, status: 503, text: async () => '' };
    return { ok: true, status: 200, text: async () => ddgHtml };
  };

  const tool = createWebSearchTool({ fetchImpl: fakeFetch, maxResults: 3, timeoutMs: 2000 });
  const out = await tool.execute({ query: 'guide' }, { groupId: '100' });
  assert.match(out, /搜索源：ddg/);
  assert.match(out, /文档指南/);
});

test('read-webpage: SSRF 内网拦截、Set-Cookie 握手重试、JSON-LD 提取与反爬 blocked 自救建议', async () => {
  const blockedLocal = await readWebpageMulti('http://127.0.0.1:5140/secret', { fetchImpl: async () => ({ ok: true }) });
  assert.equal(blockedLocal.ok, false);
  assert.equal(blockedLocal.reason, 'blocked-private-host');

  // 通用 412 + Set-Cookie 自动握手重试 + JSON-LD 提取（不绑定特定站点）
  let attempts = 0;
  const cookieHandshakeFetch = async (_url, init) => {
    attempts += 1;
    if (attempts === 1) {
      return {
        ok: false,
        status: 412,
        headers: { get: (k) => (k.toLowerCase() === 'set-cookie' ? 'sid=abc123; Path=/' : null) },
        text: async () => 'precondition failed',
      };
    }
    assert.match(String(init?.headers?.Cookie || ''), /sid=abc123/);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/html; charset=utf-8' },
      text: async () => `
        <html><head>
          <meta property="og:title" content="通用动态页面标题" />
          <script type="application/ld+json">{"headline":"测试报道","description":"这是来自 JSON-LD 的完整摘要信息，用来验证 SPA 首屏提取能力。"}</script>
        </head><body><div id="app"></div></body></html>
      `,
    };
  };
  const doc = await readWebpageMulti('https://dynamic.example.com/item/123', { fetchImpl: cookieHandshakeFetch });
  assert.equal(doc.ok, true);
  assert.equal(attempts, 2);
  assert.equal(doc.title, '通用动态页面标题');
  assert.match(doc.content, /JSON-LD/);

  const antiBotFetch = async () => ({
    ok: false,
    status: 403,
    headers: { get: () => null },
    text: async () => 'Access Denied',
  });
  const tool = createReadWebpageTool({ fetchImpl: antiBotFetch, timeoutMs: 2000 });
  const blockedOut = await tool.execute({ url: 'https://protected.example.com/post/42' }, {});
  const json = JSON.parse(blockedOut);
  assert.equal(json.ok, false);
  assert.equal(json.blocked, true);
  assert.ok(Array.isArray(json.suggested_queries) && json.suggested_queries.length > 0);
  assert.match(json.hint, /web_search/);
});

test('read-webpage: selectRelevantChunks 按 focus 优先保留相关段落', () => {
  const longText = [
    '首段概述：这是一个项目介绍。',
    '第二段：无关内容'.repeat(30),
    '第三段：关键报错原因在于证书过期，修复方式是更新配置。',
    '第四段：更多无关内容'.repeat(30),
  ].join('\n\n');
  const picked = selectRelevantChunks(longText, '报错原因 证书', 180);
  assert.match(picked, /证书过期/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ChatProvider } = require('../lib/ai/provider.js');
const { AiEngine } = require('../lib/ai/engine.js');

function baseConfig(overrides = {}) {
  return {
    aiProvider: 'openai-compatible',
    aiApiKey: 'sk-main',
    aiBaseUrl: 'https://main.example.com/v1',
    aiModel: 'main-model',
    aiTemperature: 0.7,
    aiMaxOutputTokens: 400,
    aiRequestTimeoutSeconds: 5,
    ...overrides,
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    json: async () => body,
  };
}

test('fetch failed (ETIMEDOUT / AggregateError) 时自动退避重试并切走 IPv4 兜底', async () => {
  const originalFetch = globalThis.fetch;
  const infos = [];
  let fetchCount = 0;
  let ipv4Count = 0;

  globalThis.fetch = async () => {
    fetchCount += 1;
    const inner = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const agg = new AggregateError([inner], 'connect ETIMEDOUT');
    throw new TypeError('fetch failed', { cause: agg });
  };

  try {
    const provider = new ChatProvider(
      baseConfig(),
      { info: (m) => infos.push(m), warn() {} },
      {
        retryDelaysMs: [5, 5],
        ipv4Request: async (url, headers, bodyText) => {
          ipv4Count += 1;
          assert.equal(url, 'https://main.example.com/v1/chat/completions');
          assert.equal(headers.Authorization, 'Bearer sk-main');
          const parsed = JSON.parse(bodyText);
          assert.equal(parsed.model, 'main-model');
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            payload: { choices: [{ message: { content: '兜底成功' }, finish_reason: 'stop' }] },
          };
        },
      },
    );

    const res = await provider.chat({ system: 's', user: 'u' });
    assert.equal(res.ok, true);
    assert.equal(res.text, '兜底成功');
    assert.equal(res.retries, 1);
    assert.equal(fetchCount, 1);
    assert.equal(ipv4Count, 1);
    assert.ok(infos.some((line) => /IPv4 兜底/.test(line)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('502/503/504 临时错误自动重试，401/400/500 与 AbortError 不重试', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1) 502 -> 503 -> 200
    let seq = 0;
    globalThis.fetch = async () => {
      seq += 1;
      if (seq === 1) return jsonResponse(502, { error: { message: 'bad gateway' } });
      if (seq === 2) return jsonResponse(503, { error: { message: 'unavailable' } });
      return jsonResponse(200, { choices: [{ message: { content: '恢复' }, finish_reason: 'stop' }] });
    };
    const p1 = new ChatProvider(baseConfig(), { info() {}, warn() {} }, { retryDelaysMs: [5, 5] });
    const r1 = await p1.chat({ system: 's', user: 'u' });
    assert.equal(r1.ok, true);
    assert.equal(r1.text, '恢复');
    assert.equal(r1.retries, 2);
    assert.equal(seq, 3);

    // 2) 401 / 400 / 500 不重试
    for (const status of [400, 401, 500]) {
      let count = 0;
      globalThis.fetch = async () => {
        count += 1;
        return jsonResponse(status, { error: { message: `err_${status}` } });
      };
      const p = new ChatProvider(baseConfig(), { info() {}, warn() {} }, { retryDelaysMs: [5, 5] });
      const res = await p.chat({ system: 's', user: 'u' });
      assert.equal(res.ok, false);
      assert.equal(res.status, status);
      assert.equal(count, 1, `HTTP ${status} 不应重试`);
    }

    // 3) AbortError 不重试
    let abortCount = 0;
    globalThis.fetch = async () => {
      abortCount += 1;
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };
    const pAbort = new ChatProvider(baseConfig(), { info() {}, warn() {} }, { retryDelaysMs: [5, 5] });
    const rAbort = await pAbort.chat({ system: 's', user: 'u' });
    assert.equal(rAbort.ok, false);
    assert.equal(rAbort.error, '请求超时');
    assert.equal(abortCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gemini 原生接口同样支持网络失败重试并记录 retries', async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async (url) => {
    attempts += 1;
    assert.match(String(url), /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:generateContent\?key=gk-test/);
    if (attempts === 1) {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
    }
    return jsonResponse(200, {
      candidates: [{ content: { parts: [{ text: 'gemini ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
    });
  };

  try {
    const provider = new ChatProvider(
      baseConfig({
        aiProvider: 'gemini',
        aiApiKey: 'gk-test',
        aiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        aiModel: 'gemini-2.5-flash',
      }),
      { info() {}, warn() {} },
      { retryDelaysMs: [5, 5] },
    );
    const res = await provider.chat({ system: 's', user: 'u' });
    assert.equal(res.ok, true);
    assert.equal(res.text, 'gemini ok');
    assert.equal(res.retries, 1);
    assert.equal(attempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('记忆归纳与整理支持独立接口/API Key 混用（主 OpenAI + 记忆 Gemini），并补全 consolidate groupId', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({
      url: String(url),
      auth: init?.headers?.Authorization || '',
      body: JSON.parse(init?.body || '{}'),
    });
    if (String(url).includes('mem-gemini.example.com')) {
      return jsonResponse(200, {
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify([{ category: '群内黑话', text: '测试记忆：独立记忆接口生效' }]),
            }],
          },
          finishReason: 'STOP',
        }],
      });
    }
    return jsonResponse(200, {
      choices: [{ message: { content: '主接口回复' }, finish_reason: 'stop' }],
    });
  };

  const memoryBlocks = [
    '## 2026/12/18 10:00:00 · 自动归纳 · 群内黑话\n黑话一：大肥鱼',
    '## 2026/12/18 10:05:00 · 自动归纳 · 群内黑话\n黑话二：鱼爹',
  ].join('\n\n---\n\n');

  const events = [];
  const commits = [];
  const host = {
    config: {
      aiProvider: 'openai-compatible',
      aiBaseUrl: 'https://main.example.com/v1',
      aiApiKey: 'sk-main-key',
      aiModel: 'main-chat-model',
      aiContextWindow: 20,
      aiMessageThreshold: 10,
      aiMinReplyIntervalSeconds: 0,
      enableMemory: true,
      memoryAutoLearn: false,
      memoryLearnModel: 'gemini-flash-mem',
      memoryLearnProvider: 'gemini',
      memoryLearnBaseUrl: 'https://mem-gemini.example.com/v1beta',
      memoryLearnApiKey: 'gk-mem-only',
      memoryLearnConsolidate: true,
      memoryLearnConsolidateMaxChars: 90,
      memoryLearnDailyLimit: 30,
    },
    logger: { info() {}, warn() {}, debug() {} },
    events: {
      emit: (name, payload) => events.push({ name, payload }),
    },
    readMemoryFile: async () => memoryBlocks,
    commitAutoMemory: async (_scope, payload) => commits.push(payload),
    saveMemoryToFile: async () => {},
    sendReply: async () => {},
    getOneBotApi: () => null,
    toGroupId: () => 869328396,
    extractImages: () => [],
    resolveImage: async () => '',
  };

  const engine = new AiEngine(host);
  try {
    // 1) 普通私聊/主链路仍走主配置
    const chatRes = await engine.chat({ system: 's', user: 'hi', groupId: '869328396' });
    assert.equal(chatRes.ok, true);
    assert.equal(chatRes.text, '主接口回复');

    // 2) learnNow 走记忆独立接口
    const session = { guildId: '869328396', userId: '692400912', isDirect: false, platform: 'onebot' };
    engine.state.get('onebot:869328396').push({
      id: 'm1',
      userId: '692400912',
      name: 'Nestim',
      text: '大家好，群里测试新黑话',
      images: [],
      mentions: [],
      atBot: false,
      self: false,
      at: Date.now(),
    }, 20);
    const sumRes = await engine.learnNow(session);
    assert.equal(sumRes.ok, true);

    // 3) organizeNow 走记忆独立接口且埋点带上 groupId
    const orgRes = await engine.organizeNow(session);
    assert.equal(orgRes.ok, true);
    assert.equal(orgRes.categories, 1);

    assert.equal(requests.length, 3);
    assert.equal(requests[0].url, 'https://main.example.com/v1/chat/completions');
    assert.equal(requests[0].auth, 'Bearer sk-main-key');
    assert.match(requests[1].url, /^https:\/\/mem-gemini\.example\.com\/v1beta\/models\/gemini-flash-mem:generateContent\?key=gk-mem-only$/);
    assert.match(requests[2].url, /^https:\/\/mem-gemini\.example\.com\/v1beta\/models\/gemini-flash-mem:generateContent\?key=gk-mem-only$/);

    const consolidateEnd = events.find((e) => e.name === 'ai.request.end' && e.payload.trigger === 'consolidate');
    assert.ok(consolidateEnd, '应发出 consolidate 结束事件');
    assert.equal(consolidateEnd.payload.groupId, '869328396');
  } finally {
    engine.dispose();
    globalThis.fetch = originalFetch;
  }
});

test('记忆独立配置为 inherit 或留空时均沿用主 provider', async () => {
  for (const mode of ['inherit', '']) {
    const mainCalls = [];
    const mainProvider = {
      chat: async (req) => {
        mainCalls.push(req);
        return { ok: true, text: '[{"category":"其他","text":"沿用主配置记忆"}]' };
      },
    };
    const host = {
      config: {
        aiProvider: 'openai-compatible',
        aiBaseUrl: 'https://main.example.com/v1',
        aiApiKey: 'sk-main',
        aiModel: 'main-model',
        memoryLearnModel: 'cheap-mem-model',
        memoryLearnProvider: mode,
        memoryLearnBaseUrl: '',
        memoryLearnApiKey: '',
        enableMemory: true,
        memoryLearnDailyLimit: 30,
      },
      logger: { info() {}, warn() {}, debug() {} },
      readMemoryFile: async () => '',
      commitAutoMemory: async () => {},
      saveMemoryToFile: async () => {},
      sendReply: async () => {},
      getOneBotApi: () => null,
      toGroupId: () => 123,
      extractImages: () => [],
      resolveImage: async () => '',
    };
    const engine = new AiEngine(host, { provider: mainProvider });
    try {
      const session = { guildId: '123', userId: '456', isDirect: false, platform: 'onebot' };
      engine.state.get('onebot:123').push({
        id: `m-${mode || 'empty'}`,
        userId: '456',
        name: 'u',
        text: '测试消息',
        images: [],
        mentions: [],
        atBot: false,
        self: false,
        at: Date.now(),
      }, 20);
      const res = await engine.learnNow(session);
      assert.equal(res.ok, true);
      assert.equal(mainCalls.length, 1);
      assert.equal(mainCalls[0].model, 'cheap-mem-model');
    } finally {
      engine.dispose();
    }
  }
});

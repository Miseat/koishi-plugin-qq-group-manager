import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseCardPayload, renderMessage } = require('../lib/core/text.js');
const { buildReplyPrompt } = require('../lib/ai/prompt.js');
const { detectUnverifiedActionClaim } = require('../lib/ai/agent/action-guard.js');
const { AiEngine } = require('../lib/ai/engine.js');

const identity = async (qq) => `用户${qq}`;

test('parseCardPayload: 解析 B站 JSON 小程序卡片提取来源/标题/链接', () => {
  const payload = JSON.stringify({
    prompt: '[QQ小程序]哔哩哔哩',
    meta: {
      detail_1: {
        title: '哔哩哔哩',
        desc: '【教程】如何从零手写一个轻量 Agent',
        qqdocurl: 'https://b23.tv/abc1234',
        preview: 'https://i0.hdslb.com/cover.jpg',
      },
    },
  });
  const text = parseCardPayload(payload);
  assert.ok(text.includes('哔哩哔哩'));
  assert.ok(text.includes('如何从零手写一个轻量 Agent'));
  assert.ok(text.includes('https://b23.tv/abc1234'));
  assert.ok(!text.includes('cover.jpg'), '不应把封面图片 URL 当成跳转链接');
});

test('parseCardPayload: 解析 XML 卡片与损坏 JSON 兜底', () => {
  const xml = '<msg brief="[分享] Node.js 24 发布" url="https://nodejs.org/en/blog/release/v24"><item><title>Node.js 24 发布</title><summary>内置 zstd 与 sqlite 支持</summary></item><source name="网页分享"/></msg>';
  const parsed = parseCardPayload(xml);
  assert.ok(parsed.includes('Node.js 24 发布'));
  assert.ok(parsed.includes('内置 zstd 与 sqlite 支持'));
  assert.ok(parsed.includes('https://nodejs.org/en/blog/release/v24'));

  assert.equal(parseCardPayload('{broken json'), '[卡片消息]');
});

test('renderMessage & renderQuote: 卡片元素渲染 + 引用仅含 id 不丢弃', async () => {
  const cardData = JSON.stringify({
    meta: { news: { tag: '知乎', title: '大模型 KV Cache 优化实战', jumpUrl: 'https://zhuanlan.zhihu.com/p/12345' } },
  });
  const msg = await renderMessage(
    {
      elements: [{ type: 'json', attrs: { data: cardData } }],
      quote: { id: 'q-999', user: { id: '20002', name: '小明' }, content: '' },
    },
    identity,
    { selfId: '99999' },
  );
  assert.ok(msg.text.includes('大模型 KV Cache 优化实战'));
  assert.ok(msg.text.includes('https://zhuanlan.zhihu.com/p/12345'));
  assert.ok(msg.quote, '仅含 quote.id 时不能返回 undefined，必须保留 id 供 get_msg 回查');
  assert.equal(msg.quote.id, 'q-999');
});

test('prompt: 静态 system 含语境理解与卡片读页规则，管理员段含记忆整理工具', () => {
  const current = {
    id: 'm1',
    userId: '10001',
    name: '群主',
    role: 'owner',
    text: '帮我整理一下记忆',
    images: [],
    mentions: [],
    atBot: true,
    self: false,
    at: Date.now(),
  };
  const built = buildReplyPrompt({
    selfName: '大肥鱼',
    persona: '',
    groupId: '869328396',
    records: [],
    current,
    mention: true,
    followup: false,
    allowPass: false,
    memories: [],
    maxReplyChars: 120,
    webSearchEnabled: true,
    adminToolsEnabled: true,
    toneHint: '字面像认真提问（仅供参考）',
  });
  assert.ok(built.system.includes('完整理解真实语境'));
  assert.ok(built.system.includes('卡片/小程序'));
  assert.ok(built.user.includes('summarize_memory'));
  assert.ok(built.user.includes('organize_memory'));
  assert.ok(built.user.includes('轻量启发式参考，非硬指令'));
});

test('action-guard: 拦截嘴上声称已整理记忆但未调工具', () => {
  const blocked = detectUnverifiedActionClaim('已经帮你把本群记忆整理完了', []);
  assert.equal(blocked.claimed, true);
  assert.equal(blocked.actionKind, 'memory');

  const ok = detectUnverifiedActionClaim('已经帮你把本群记忆整理完了', [
    { name: 'organize_memory', ok: true, durationMs: 12 },
  ]);
  assert.equal(ok.claimed, false);

  const neg = detectUnverifiedActionClaim('现在没法整理记忆', []);
  assert.equal(neg.claimed, false);
});

test('AiEngine: resolveSessionImages 支持私聊引用图片与 get_msg 回查，renderSession 渲染转发与卡片', async () => {
  let fetchedQuoteId = '';
  const engine = new AiEngine({
    config: {
      aiEnableImageRecognition: true,
      aiImageMaxCount: 2,
      aiReadForwardMessage: true,
      aiForwardMaxNodes: 10,
    },
    logger: { info() {}, warn() {} },
    extractImages(src) {
      if (src?.mockImg) return [{ url: src.mockImg, ref: src.mockImg, sticker: false }];
      return [];
    },
    async fetchQuotedImages(_session, quote) {
      fetchedQuoteId = quote.id;
      return [{ url: 'https://img.example/quoted.png', ref: 'qref', sticker: false }];
    },
    async resolveImage(ref) {
      return `data:image/png;base64,ZmFrZQ==#${ref}`;
    },
    getOneBotApi() {
      return {
        async getForwardMsg() {
          return {
            messages: [
              {
                sender: { nickname: '甲' },
                message: [
                  { type: 'text', data: { text: '看看这个视频 ' } },
                  {
                    type: 'json',
                    data: {
                      data: JSON.stringify({
                        meta: { detail_1: { title: 'B站', desc: '测试视频', qqdocurl: 'https://b23.tv/xyz' } },
                      }),
                    },
                  },
                ],
              },
              {
                sender: { nickname: '乙' },
                message: [{ type: 'image', data: { file: 'a.jpg' } }],
              },
            ],
          };
        },
      };
    },
    readMemoryFile: async () => '',
    writeMemoryFile: async () => {},
    sendReply: async () => {},
  });

  // 1) 引用只带 quote.id 时能通过 fetchQuotedImages 回查出图
  const imgs = await engine.resolveSessionImages({
    quote: { id: 'msg-quote-42' },
  });
  assert.equal(fetchedQuoteId, 'msg-quote-42');
  assert.equal(imgs.length, 1);
  assert.ok(imgs[0].startsWith('data:image/png;base64,'));

  // 2) renderSession 同时渲染合并转发（含卡片链接）与引用原文
  const rendered = await engine.renderSession({
    elements: [{ type: 'forward', attrs: { id: 'fwd-1' } }],
    quote: { id: 'q-1', user: { name: '张三' }, content: '上一条消息' },
  });
  assert.equal(rendered.hasForwards, true);
  assert.ok(rendered.forwardText.includes('甲: 看看这个视频'));
  assert.ok(rendered.forwardText.includes('https://b23.tv/xyz'));
  assert.ok(rendered.forwardText.includes('乙: [图片]'));
  assert.equal(rendered.quoteText, '上一条消息');
  assert.equal(rendered.quoteWho, '张三');
});

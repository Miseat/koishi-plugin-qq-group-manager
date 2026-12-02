import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AiEngine } = require('../lib/ai/engine.js');
const { buildUserPrompt } = require('../lib/ai/prompt.js');

const GROUP = '1103369527';

function makeEngine() {
  const host = {
    config: {
      aiProvider: 'openai-compatible',
      aiApiKey: 'sk-test',
      aiBaseUrl: 'https://api.deepseek.com',
      aiModel: 'deepseek-chat',
      aiMaxOutputTokens: 100,
      aiAgentName: '大肥鱼',
    },
    logger: { info() {}, warn() {} },
    ctx: { bots: [{ platform: 'onebot', selfId: '3080427057' }] },
    getOneBotApi: () => null,
    toGroupId: () => Number(GROUP),
    extractImages: () => [],
    resolveImage: async () => '',
    sendReply: async () => {},
    readMemoryFile: async () => '',
  };
  return new AiEngine(host, { provider: { chat: async () => ({ ok: true, text: 'x' }) } });
}

test('自身发言会进入上下文，并在下一轮 prompt 标成（你）', () => {
  const engine = makeEngine();
  try {
    engine.recordSelf({ guildId: GROUP, platform: 'onebot', bot: { selfId: '3080427057' } }, '我刚说过这句');
    const state = engine.state.peek(`onebot:${GROUP}`);
    assert.ok(state, '应写入群状态');
    assert.equal(state.records.at(-1).self, true);
    assert.equal(state.records.at(-1).text, '我刚说过这句');

    const prompt = buildUserPrompt({
      selfName: '大肥鱼',
      groupId: GROUP,
      records: state.records,
      current: {
        id: 'user-1',
        userId: '1',
        name: '群友',
        role: 'member',
        text: '你刚说啥',
        at: Date.now(),
        images: [],
        mentions: [],
        self: false,
      },
      memories: [],
      allowPass: true,
      mention: true,
      followup: false,
    });
    assert.match(prompt, /大肥鱼\(你#3080427057\): 我刚说过这句/);
  } finally {
    engine.dispose();
  }
});

test('主动话题也会写回自身上下文', () => {
  const engine = makeEngine();
  try {
    engine.recordSelfText(GROUP, '今天降温了，你们冷不冷');
    const state = engine.state.peek(`onebot:${GROUP}`);
    assert.equal(state.records.at(-1).self, true);
    assert.equal(state.records.at(-1).text, '今天降温了，你们冷不冷');
  } finally {
    engine.dispose();
  }
});

test('发送失败回滚不会残留自身发言', () => {
  const engine = makeEngine();
  try {
    const session = { guildId: GROUP, platform: 'onebot', bot: { selfId: '3080427057' } };
    engine.recordSelf(session, '这条没发出去', 'self-test');
    assert.ok(engine.state.peek(`onebot:${GROUP}`).records.some((item) => item.id === 'self-test'));
    engine.removeSelfRecord(session, 'self-test');
    assert.ok(!engine.state.peek(`onebot:${GROUP}`).records.some((item) => item.id === 'self-test'));
  } finally {
    engine.dispose();
  }
});

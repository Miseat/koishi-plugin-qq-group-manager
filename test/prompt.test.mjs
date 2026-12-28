import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildReplyPrompt, PASS_TOKEN } = require('../lib/ai/prompt.js');

function rec(overrides) {
  return {
    id: 'x',
    userId: '1',
    name: '群友',
    role: 'member',
    text: '内容',
    images: [],
    mentions: [],
    self: false,
    at: Date.now(),
    ...overrides,
  };
}

function input(overrides = {}) {
  const current = rec({ id: 'cur', userId: '2', name: '冬木', role: 'admin', text: '明天几点开会？', at: Date.now() });
  return {
    selfName: 'MeowBot',
    persona: '你是群友。',
    groupId: '1103369527',
    records: [
      rec({ id: 'a', userId: '3', name: '段云翔', text: '借号这种事', at: Date.now() - 60_000 }),
      rec({ id: 'b', userId: '4', name: '小明', text: '哈哈哈', at: Date.now() - 30_000 }),
      current,
    ],
    current,
    mention: false,
    followup: false,
    allowPass: true,
    memories: [],
    maxReplyChars: 80,
    ...overrides,
  };
}

test('上下文严格按时间顺序，当前消息只出现一次', () => {
  const { user } = buildReplyPrompt(input());
  const idxA = user.indexOf('借号这种事');
  const idxB = user.indexOf('哈哈哈');
  const idxCur = user.indexOf('明天几点开会');
  assert.ok(idxA >= 0 && idxB > idxA && idxCur > idxB, '消息顺序应保持时间序');
  assert.equal(user.split('明天几点开会').length - 1, 1, '当前消息不应重复出现');
  assert.match(user, /【当前消息】/);
  assert.doesNotMatch(user, /SELECTED_TARGET|不要优先回复最后一条|不要回复最后一条/);
});

test('群名片与角色会出现在提示词里', () => {
  const { user } = buildReplyPrompt(input());
  assert.match(user, /冬木\(管理员#2\)/);
  assert.match(user, /段云翔\(成员#3\)/);
});

test('引用内容以「回复 某某」形式出现', () => {
  const current = rec({
    id: 'cur2',
    name: '冬木',
    text: '这个呢',
    quote: { userId: '3', name: '段云翔', text: '账号还是自己养吧' },
  });
  const { user } = buildReplyPrompt(input({ current, records: [current] }));
  assert.match(user, /「回复 段云翔#3：账号还是自己养吧」/);
});

test('机器人自己的历史发言显示为「你」', () => {
  const current = rec({ id: 'cur3', text: '你刚才说什么？' });
  const self = rec({ id: 's1', userId: '9999', name: 'MeowBot', self: true, text: '我说的是明天下午' });
  const { user } = buildReplyPrompt(input({ current, records: [self, current] }));
  assert.match(user, /MeowBot\(你#9999\): 我说的是明天下午/);
});

test('允许 pass 时 user 尾段包含 pass 规则，且 system 前缀跨群/跨模式保持字节级一致', () => {
  const passPrompt = buildReplyPrompt(input({ allowPass: true }));
  assert.match(passPrompt.user, new RegExp(PASS_TOKEN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(passPrompt.user, /不需要你接话/);

  const mentionPrompt = buildReplyPrompt(input({ allowPass: false, mention: true, groupId: '999999' }));
  assert.match(mentionPrompt.user, /必须回应/);
  assert.doesNotMatch(mentionPrompt.user, /只输出 <pass\/>/);
  assert.equal(passPrompt.system, mentionPrompt.system, '跨群与 allowPass 切换时 system 静态前缀应完全一致');
});

test('记忆只在传入时出现，并明确允许忽略', () => {
  const without = buildReplyPrompt(input());
  assert.doesNotMatch(without.user, /记忆/);

  const withMemory = buildReplyPrompt(input({ memories: ['例会每周一 19:00'] }));
  assert.match(withMemory.user, /【可能相关的记忆】/);
  assert.match(withMemory.user, /不相关就必须忽略/);
});

test('外部风格段插在静态规则之后，且与规则冲突时以规则为准', () => {
  const { system } = buildReplyPrompt(input({ styleSections: ['STYLE_MARKER'] }));
  assert.match(system, /【说话风格】/);
  assert.match(system, /STYLE_MARKER/);
  assert.ok(system.indexOf('必须遵守') < system.indexOf('STYLE_MARKER'), '风格段应在基础规则之后');
  assert.match(system, /与上面的规则冲突时，以上面的规则为准/);
});

test('Cache 友好：含 <!--qqgm:dynamic--> 的动态追加风格/黑话移入 user，system 静态前缀保持字节级一致', () => {
  const base = {
    selfName: '小助手',
    persona: '测试人设',
    groupId: '10001',
    records: [],
    current: { id: 'm1', userId: 'u1', name: '小明', role: 'member', text: '测试', images: [], mentions: [], atBot: true, self: false, at: Date.now() },
    mention: true,
    followup: false,
    allowPass: false,
    memories: [],
    maxReplyChars: 80,
  };
  const r1 = buildReplyPrompt({ ...base, styleSections: ['STATIC_PRIMARY'] });
  const r2 = buildReplyPrompt({ ...base, styleSections: ['STATIC_PRIMARY\n<!--qqgm:dynamic-->\nDYNAMIC_EXTRA_SLANG'] });
  assert.equal(r1.system, r2.system, '动态追加风格不应改变 system prompt 静态前缀');
  assert.doesNotMatch(r2.system, /DYNAMIC_EXTRA_SLANG/);
  assert.match(r2.user, /DYNAMIC_EXTRA_SLANG/);
});

test('规则包含中文 @ 主语归属说明', () => {
  const { system } = buildReplyPrompt(input());
  assert.match(system, /@B xxx/);
  assert.match(system, /张冠李戴/);
});

test('相邻历史消息间隔 >= 2 分钟时插入时间断层分隔线，< 2 分钟不插入', () => {
  const base = Date.now();
  const r1 = rec({ id: 'h1', userId: '1', name: '还记得', text: '@无底洞 铂金了', at: base - 240_000 });
  const r2 = rec({ id: 'h2', userId: '1', name: '还记得', text: '唉', at: base - 239_000 });
  const r3 = rec({ id: 'h3', userId: '2', name: '喷火龙', text: '@无底洞 牙不痛嘛', at: base - 59_000 });
  const cur = rec({ id: 'h4', userId: '2', name: '喷火龙', text: '[表情]', at: base - 58_000 });
  const { user } = buildReplyPrompt(input({ records: [r1, r2, r3, cur], current: cur }));
  assert.match(user, /--- 间隔 3 分钟（新时段，注意区分发言人与话题）---/);
  const matches = user.match(/--- 间隔/g) || [];
  assert.equal(matches.length, 1, '仅在 >= 2 分钟断层处插入一次分隔线');
});

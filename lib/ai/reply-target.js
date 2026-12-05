"use strict";
/**
 * 模型输出里的「回复目标」解析（纯函数，便于单测）。
 *
 * 约定：模型要回复某条历史消息时，输出
 *   <reply to="#3">正文</reply>
 * 索引只在本轮提示词里有效；不写标签时默认回复当前消息。
 *
 * 这里只做解析与目标校验，不负责发送。校验失败一律回退当前消息，
 * 避免模型编造索引导致引用到不存在的消息。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseReplyTarget = parseReplyTarget;
exports.resolveReplyTarget = resolveReplyTarget;
const REPLY_RE = /<reply\s+to\s*=\s*["'“”]?#?(\d+)["'“”]?\s*>([\s\S]*?)(?:<\/reply\s*>|$)/i;
/**
 * 解析模型输出。
 *
 * 兼容：
 * - <reply to="#3">正文</reply>
 * - <reply to='3'>正文
 * - <reply to=3>正文</reply>
 */
function parseReplyTarget(raw) {
    const value = String(raw || '');
    const match = REPLY_RE.exec(value);
    if (!match)
        return { text: value.trim(), explicit: false };
    const index = Number(match[1]);
    let text = String(match[2] || '').trim();
    if (!text) {
        // 标签里没正文时，把标签外的内容当作正文，避免整条消息丢失
        const before = value.slice(0, match.index).trim();
        const after = value.slice(match.index + match[0].length).trim();
        text = [before, after].filter(Boolean).join(' ').trim();
    }
    return {
        text,
        index: Number.isFinite(index) && index > 0 ? Math.floor(index) : undefined,
        explicit: true,
    };
}
/** 用本轮索引表校验模型指定的目标；非法目标回退当前消息。 */
function resolveReplyTarget(indexMap, current, index) {
    if (!index) {
        return { record: current, explicit: false, valid: true, reason: 'implicit-current' };
    }
    const record = indexMap.get(index);
    if (!record) {
        return { record: current, explicit: true, valid: false, reason: 'unknown-index' };
    }
    if (record.self) {
        return { record: current, explicit: true, valid: false, reason: 'self' };
    }
    if (record.command) {
        return { record: current, explicit: true, valid: false, reason: 'command' };
    }
    return { record, explicit: true, valid: true, reason: 'explicit' };
}

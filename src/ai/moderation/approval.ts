/**
 * AI 管控踢人审批管理器（纯 TypeScript，零 Koishi 依赖）。
 *
 * 规则：
 * - AI 永远不直接踢人，只能发起待审批工单（短编号 #K101）；
 * - 只有管理员 / 群主 / 插件主人可批准或拒绝；
 * - 支持两种审批方式：
 *   1) 命令：`[approve] #K101` / `[reject] #K101`（也兼容不带 #）
 *   2) 引用审批提示消息直接回复“同意 / 通过 / 确认 / 踢 / 批准”或“拒绝 / 驳回 / 取消 / 不踢”；
 * - 超时未审批自动过期（默认 10 分钟）。
 */

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface KickApprovalTicket {
  id: string;
  actionId: string;
  groupId: string;
  targetUserId: string;
  targetName: string;
  messageId: string;
  snippet: string;
  reason: string;
  severity: string;
  noticeMessageId?: string;
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
  approverId?: string;
  resolvedAt?: number;
}

export interface ApprovalResolveResult {
  ok: boolean;
  ticket?: KickApprovalTicket;
  error?: string;
}

const APPROVE_WORDS_RE = /^(?:同意|通过|批准|确认|可以|踢|踢了|踢吧|ok|yes|approve|y)$/i;
const REJECT_WORDS_RE = /^(?:拒绝|驳回|取消|不踢|算了|否|no|reject|cancel|n)$/i;

export function parseApprovalReplyText(raw: string): 'approve' | 'reject' | null {
  const text = String(raw || '')
    .replace(/<at\b[^>]*\/?>/gi, ' ')
    .replace(/\[CQ:[^\]]+\]/gi, ' ')
    .replace(/[。！!？?，,.\s]+/g, '')
    .trim();
  if (!text) return null;
  if (APPROVE_WORDS_RE.test(text)) return 'approve';
  if (REJECT_WORDS_RE.test(text)) return 'reject';
  return null;
}

export function parseApprovalCommand(raw: string): { decision: 'approve' | 'reject'; code: string } | null {
  const text = String(raw || '').trim();
  const m = /^\[(approve|reject|同意|拒绝|通过|驳回)\]\s*#?([A-Za-z0-9_-]+)?/i.exec(text);
  if (!m) return null;
  const cmd = m[1].toLowerCase();
  const decision: 'approve' | 'reject' =
    cmd === 'approve' || cmd === '同意' || cmd === '通过' ? 'approve' : 'reject';
  const code = String(m[2] || '').trim().toUpperCase();
  return { decision, code };
}

export class KickApprovalStore {
  private seq = 100;
  private tickets = new Map<string, KickApprovalTicket>();
  private byNoticeMsg = new Map<string, string>();

  constructor(private now: () => number = () => Date.now()) {}

  create(input: {
    actionId: string;
    groupId: string;
    targetUserId: string;
    targetName: string;
    messageId: string;
    snippet: string;
    reason: string;
    severity?: string;
    ttlMinutes?: number;
  }): KickApprovalTicket {
    this.seq += 1;
    const id = `K${this.seq}`;
    const createdAt = this.now();
    const ttlMs = Math.max(1, Math.min(120, Number(input.ttlMinutes ?? 10))) * 60_000;
    const ticket: KickApprovalTicket = {
      id,
      actionId: input.actionId,
      groupId: String(input.groupId),
      targetUserId: String(input.targetUserId),
      targetName: String(input.targetName || input.targetUserId),
      messageId: String(input.messageId || ''),
      snippet: String(input.snippet || '').slice(0, 160),
      reason: String(input.reason || '').slice(0, 240),
      severity: String(input.severity || 'high'),
      createdAt,
      expiresAt: createdAt + ttlMs,
      status: 'pending',
    };
    this.tickets.set(id, ticket);
    return ticket;
  }

  bindNoticeMessage(ticketId: string, noticeMessageId: string): void {
    const id = String(ticketId || '').toUpperCase().replace(/^#/, '');
    const msgId = String(noticeMessageId || '').trim();
    const ticket = this.tickets.get(id);
    if (!ticket || !msgId) return;
    ticket.noticeMessageId = msgId;
    this.byNoticeMsg.set(msgId, id);
  }

  /** 清理已过期工单并返回本次刚过期的列表（便于上报监控）。 */
  pruneExpired(): KickApprovalTicket[] {
    const now = this.now();
    const expired: KickApprovalTicket[] = [];
    for (const ticket of this.tickets.values()) {
      if (ticket.status === 'pending' && now >= ticket.expiresAt) {
        ticket.status = 'expired';
        ticket.resolvedAt = now;
        expired.push(ticket);
      }
    }
    return expired;
  }

  findPendingByNotice(groupId: string, noticeMessageId: string): KickApprovalTicket | null {
    this.pruneExpired();
    const id = this.byNoticeMsg.get(String(noticeMessageId || '').trim());
    if (!id) return null;
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.status !== 'pending' || ticket.groupId !== String(groupId)) return null;
    return ticket;
  }

  findPending(groupId: string, code?: string): KickApprovalTicket | null {
    this.pruneExpired();
    const gid = String(groupId);
    const normalized = String(code || '').trim().toUpperCase().replace(/^#/, '');
    if (normalized) {
      const ticket = this.tickets.get(normalized);
      if (!ticket || ticket.groupId !== gid) return null;
      return ticket.status === 'pending' ? ticket : null;
    }
    // 未指定单号时，取该群最近一条待审批工单
    let latest: KickApprovalTicket | null = null;
    for (const ticket of this.tickets.values()) {
      if (ticket.groupId === gid && ticket.status === 'pending') {
        if (!latest || ticket.createdAt > latest.createdAt) latest = ticket;
      }
    }
    return latest;
  }

  resolve(
    groupId: string,
    code: string,
    decision: 'approve' | 'reject',
    approverId: string,
  ): ApprovalResolveResult {
    const ticket = this.findPending(groupId, code);
    if (!ticket) {
      return { ok: false, error: code ? `未找到待审批工单 #${code.replace(/^#/, '')}（可能已处理或已过期）。` : '当前群没有待审批的踢人申请。' };
    }
    ticket.status = decision === 'approve' ? 'approved' : 'rejected';
    ticket.approverId = String(approverId);
    ticket.resolvedAt = this.now();
    return { ok: true, ticket };
  }

  listPending(groupId?: string): KickApprovalTicket[] {
    this.pruneExpired();
    const gid = groupId ? String(groupId) : '';
    return [...this.tickets.values()]
      .filter((t) => t.status === 'pending' && (!gid || t.groupId === gid))
      .sort((a, b) => b.createdAt - a.createdAt);
  }
}

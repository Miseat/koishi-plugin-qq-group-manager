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
export declare function parseApprovalReplyText(raw: string): 'approve' | 'reject' | null;
export declare function parseApprovalCommand(raw: string): {
    decision: 'approve' | 'reject';
    code: string;
} | null;
export declare class KickApprovalStore {
    private now;
    private seq;
    private tickets;
    private byNoticeMsg;
    constructor(now?: () => number);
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
    }): KickApprovalTicket;
    bindNoticeMessage(ticketId: string, noticeMessageId: string): void;
    /** 清理已过期工单并返回本次刚过期的列表（便于上报监控）。 */
    pruneExpired(): KickApprovalTicket[];
    findPendingByNotice(groupId: string, noticeMessageId: string): KickApprovalTicket | null;
    findPending(groupId: string, code?: string): KickApprovalTicket | null;
    resolve(groupId: string, code: string, decision: 'approve' | 'reject', approverId: string): ApprovalResolveResult;
    listPending(groupId?: string): KickApprovalTicket[];
}

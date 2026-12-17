/**
 * 主插件内置 Agent 决策/结果/策略持久化存储（纯 TypeScript，零外部依赖）。
 *
 * 当未安装 `qqgm-sqlite` 时自动启用，提供与 `qqgm-sqlite` 的 `AgentDecisionStore`
 * 完全一致的接口，落盘到 `data/qqgm-agent-store.json`（原子写盘 + 保留期自动裁剪）。
 */
export declare function extractBigrams(text: string): Set<string>;
export declare function hybridLexicalScore(query: string, target: string): number;
export declare class BuiltinAgentStore {
    readonly file: string;
    private data;
    private readonly maxDecisions;
    constructor(baseDir: string, options?: {
        file?: string;
        maxDecisions?: number;
    });
    private load;
    private flush;
    recordDecision(entry?: Record<string, any>): any;
    listOutcomes(decisionId: string): any[];
    getDecision(decisionId: string): any | null;
    addOutcome(decisionId: string, opts?: {
        type?: string;
        operatorId?: string;
        operatorName?: string;
        reason?: string;
        meta?: any;
        updateStatus?: string | null;
    }): any | null;
    listDecisions(opts?: {
        groupId?: string;
        userId?: string;
        status?: string;
        source?: string;
        limit?: number;
        offset?: number;
    }): any[];
    autoUpholdPending(graceMs?: number, now?: number): number;
    getUserRiskHistory(groupId: string, userId: string, opts?: {
        windowDays?: number;
        now?: number;
    }): any[];
    savePolicyVersion(opts?: {
        scopeKind?: string;
        scopeId?: string;
        params?: Record<string, any>;
        reason?: string;
        createdBy?: string;
    }): any;
    getActivePolicyVersion(scopeKind?: string, scopeId?: string): any | null;
    listPolicyVersions(opts?: {
        scopeKind?: string;
        scopeId?: string;
        limit?: number;
    }): any[];
    rollbackPolicyVersion(opts?: {
        scopeKind?: string;
        scopeId?: string;
        targetVersion?: number;
        createdBy?: string;
        reason?: string;
    }): any | null;
    stats(opts?: {
        groupId?: string;
        days?: number;
    }): Record<string, number>;
    recordMessage(opts?: {
        groupId?: string;
        messageId?: string;
        userId?: string;
        userName?: string;
        content?: string;
        topicId?: string;
        inContext?: number | boolean;
        createdAt?: number;
    }): any | null;
    searchMessages(opts?: {
        groupId?: string;
        userId?: string;
        keyword?: string;
        limit?: number;
        sinceMs?: number;
        now?: number;
    }): any[];
    pruneMessages(retentionDays?: number, now?: number): number;
    updateTopicState(groupId: string, opts?: {
        topicKey?: string;
        name?: string;
        keywords?: string[];
        now?: number;
    }): any | null;
    listTopics(groupId: string, opts?: {
        status?: string;
        limit?: number;
    }): any[];
    /** 无 sqlite 兜底：记录反思记忆（带 source=reflection 与防重写指纹检查） */
    addReflection(entry: {
        groupId: string;
        category?: string;
        label?: string;
        content: string;
        trigger?: string;
    }): any | null;
    listReflections(opts?: {
        groupId?: string;
        includeInactive?: boolean;
        limit?: number;
    }): any[];
    rejectReflection(id: number | string, opts?: {
        operator?: string;
    }): {
        ok: boolean;
        id?: number;
        error?: string;
    };
    restoreReflection(id: number | string, opts?: {
        operator?: string;
    }): {
        ok: boolean;
        id?: number;
        error?: string;
    };
}

/**
 * Agentic Memory 只读检索工具集（零 Koishi 依赖）。
 *
 * 把「何时取用记忆、取哪段历史、查谁的风险记录」交给模型通过 Tool Calling 自主决策，
 * 替代过去把全量记忆单方面硬塞进 prompt 的做法。
 */
import type { ToolDefinition } from './types';
export interface AgentMemoryToolDeps {
    groupId: string;
    scope: {
        kind: string;
        id: string;
    };
    /** 可选 qqgm-sqlite 实例 */
    qqgmDb?: any;
    /** AgentDecisionStore 或 BuiltinAgentStore */
    agentStore?: any;
    /** 无 sqlite 时的记忆读取降级 */
    readMemoryFile?: (scope: any) => Promise<string>;
    /** 内存最近上下文（用于历史库刚启动时兜底） */
    recentRecords?: Array<{
        id?: string;
        userId?: string;
        name?: string;
        text?: string;
        at?: number;
    }>;
    now?: () => number;
}
/**
 * 轻量本地提取话题候选，用于驱动话题生命周期状态机（不额外调模型）。
 */
export declare function extractTopicCandidate(text: string, poolTopic?: string): {
    topicKey: string;
    name: string;
    keywords: string[];
} | null;
/**
 * 薄常驻底色记忆：启用 Agentic Memory 时，仅常驻注入高价值/置顶/群规/误判反思条目，
 * 控制在约 220 字（≤150 tokens）以内，其余交给 `search_memory` 按需召回。
 */
export declare function selectThinBaselineMemories(rawBlocks: Array<{
    text: string;
}>, options?: {
    maxItems?: number;
    maxTotalChars?: number;
}): string[];
export declare function createAgentMemoryTools(deps: AgentMemoryToolDeps): ToolDefinition[];

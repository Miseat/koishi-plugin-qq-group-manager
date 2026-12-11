/**
 * 通用多级抗反爬网页读取工具（read_webpage）。
 *
 * 设计原则：不靠堆砌站点硬编码，用通用机制覆盖绝大多数静态页、SPA 动态页和基础反爬页：
 * 1. 智能直连（完整现代浏览器头 + 首次 Set-Cookie 自动握手重试 + 正文/OG/JSON-LD/SPA 首屏元数据通用提取）
 * 2. 服务端 Fetch（仅在当前 API 环境支持时自动启用，不强绑特定模型厂商）
 * 3. 无头渲染代理（Jina Reader 严格短超时兜底，绝不拖死整轮工具预算）
 * 4. 快速失败与自救：遇到强反爬/登录墙秒级返回 `blocked` 与建议搜索词，让大模型在下一轮用 `web_search` 曲线救国。
 *
 * 保留既有 GitHub/npm 基础适配器作为轻量加速，不再为单站点堆砌特化脚本。
 */
import { type PageDoc } from '../pageread';
import type { ToolDefinition } from './types';
export interface ReadWebpageToolOptions {
    apiKey?: string;
    baseUrl?: string;
    githubToken?: string;
    timeoutMs?: number;
    maxChars?: number;
    fetchImpl?: typeof fetch;
    getCache?: (key: string) => string | null;
    setCache?: (key: string, value: string) => void;
}
/** 按 focus 关键词对段落相关性打分，优先保留最相关内容而不是盲截前 N 字。 */
export declare function selectRelevantChunks(content: string, focus: string, maxChars: number): string;
/** 通用提取 HTML 中的结构化元数据（title / meta description / OG / JSON-LD），专门补强 SPA 页面。 */
export declare function extractStructuredMetadata(html: string): {
    title: string;
    summary: string;
};
export declare function readWebpageMulti(rawUrl: string, options?: ReadWebpageToolOptions & {
    signal?: AbortSignal;
}): Promise<PageDoc & {
    blocked?: boolean;
    tried?: string[];
    suggestedQueries?: string[];
}>;
export declare function createReadWebpageTool(options: ReadWebpageToolOptions): ToolDefinition<{
    url: string;
    focus?: string;
}>;

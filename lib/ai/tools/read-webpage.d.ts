/**
 * 多级抗反爬网页读取工具（read_webpage）。
 *
 * 读取优先级（零额外 Key，跨模型通用）：
 * 1. 站点公开 API 适配器：GitHub（仓库/Issue/PR）、npm、B站（video/b23.tv）、Wikipedia / 萌娘百科
 * 2. Jina Reader（https://r.jina.ai/{url}，内置无头渲染过 SPA / JS 与基础反爬，转 Markdown）
 * 3. DeepSeek Fetch（仅在 DeepSeek 环境下尝试）
 * 4. 直连 HTML 抓取 + 正文清洗兜底（带反爬/登录墙检测）
 *
 * 支持 `focus` 参数按段落相关性打分截取最相关片段；
 * 若遇到强反爬/登录墙，明确返回 `blocked` 并引导模型改用 `web_search` 搜站外讨论。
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
export declare function readWebpageMulti(rawUrl: string, options?: ReadWebpageToolOptions & {
    signal?: AbortSignal;
}): Promise<PageDoc & {
    blocked?: boolean;
    tried?: string[];
}>;
export declare function createReadWebpageTool(options: ReadWebpageToolOptions): ToolDefinition<{
    url: string;
    focus?: string;
}>;

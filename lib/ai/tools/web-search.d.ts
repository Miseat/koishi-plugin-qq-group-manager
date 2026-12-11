/**
 * 零 Key 多源联网搜索工具（web_search）。
 *
 * 降级顺序：
 * 1. DeepSeek Search（仅在 aiBaseUrl 为 deepseek 且有 apiKey 时优先尝试，复用现有 Key）
 * 2. Bing 轻量网页检索（cn.bing.com，国内服务器直连快、零 Key、中英文稳定）
 * 3. DuckDuckGo Lite（零 Key，海外兜底）
 *
 * 纯 TypeScript，零 Koishi 依赖。
 */
import { type WebSearchResult } from '../websearch';
import type { ToolDefinition } from './types';
export interface MultiSearchOptions {
    apiKey?: string;
    baseUrl?: string;
    maxResults?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    /** 可选配额检查回调；返回错误文案表示超限 */
    checkQuota?: (groupId: string) => string | null;
    /** 可选缓存读写 */
    getCache?: (key: string) => string | null;
    setCache?: (key: string, value: string) => void;
}
/** 解码 Bing 重定向链接里的 `u=a1<base64url>`，拿到真实目标 URL。 */
export declare function decodeBingUrl(rawUrl: string): string;
export declare function parseBingHtml(html: string, maxResults?: number): WebSearchResult[];
export declare function parseDuckDuckGoLiteHtml(html: string, maxResults?: number): WebSearchResult[];
export declare function runMultiWebSearch(query: string, options?: MultiSearchOptions & {
    signal?: AbortSignal;
}): Promise<{
    ok: boolean;
    source: string;
    results: WebSearchResult[];
    errors: string[];
}>;
export declare function createWebSearchTool(options: MultiSearchOptions): ToolDefinition<{
    query: string;
    count?: number;
}>;

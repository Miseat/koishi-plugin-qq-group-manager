/**
 * 链接与网页精读（1.7.4）。
 *
 * 触发场景：
 * - 用户明确给出链接（单独发、@ 了 bot、引用/转发里带的，或说了“看看/读一下/这 issue 什么问题”）；
 * - 用户明确要求“仔细查/深入看看”，但没有给链接。
 *
 * 读取顺序：
 * - 适配器（GitHub issue/PR/仓库、npm 包）→ 平台 API；
 * - 其它网页 → DeepSeek Fetch API（服务端抓取并转 Markdown）；
 * - 失败返回 ok:false，由提示词要求模型直说打不开，禁止编造。
 */
export interface PageDoc {
    ok: boolean;
    title: string;
    url: string;
    kind: string;
    meta: string;
    content: string;
    reason?: string;
}
export interface ReadPageOptions {
    apiKey: string;
    baseUrl: string;
    timeoutMs: number;
    maxChars: number;
    githubToken?: string;
    fetchImpl?: typeof fetch;
}
interface RequestOptions extends ReadPageOptions {
    fetchImpl: typeof fetch;
}
export interface PageAdapter {
    name: string;
    match(url: URL): boolean;
    read(url: URL, raw: string, options: RequestOptions): Promise<PageDoc>;
}
/** 从一段文本里抽取 http(s) 链接，去重并过滤内网地址。 */
export declare function extractUrls(text: string): string[];
export declare function stripUrls(text: string): string;
/** 判断一条消息是不是“明确要 bot 打开链接看”；聊天里顺手提到的不算。 */
export declare function isExplicitUrlRequest(rawText: string, options?: {
    atBot?: boolean;
}): boolean;
/** 判断“仔细查/进去看”这类明确指令；普通提问和“仔细想想”不算。 */
export declare function hasDeepReadIntent(rawText: string): boolean;
export declare function cleanPageContent(raw: string): string;
/** 按段落/句号边界截断，避免把一句话切成半截。 */
export declare function clipByParagraph(raw: string, maxChars: number): {
    text: string;
    truncated: boolean;
};
export interface GitHubTarget {
    owner: string;
    repo: string;
    kind: 'issue' | 'pull' | 'repo';
    number?: number;
    canonical: string;
}
/** 识别 GitHub issue / PR / 仓库主页；其它 github.com 路径交给普通 Fetch。 */
export declare function parseGitHubUrl(raw: string): GitHubTarget | null;
/** 从 npmjs.com 包页面里解析包名（含 scoped 与指定版本）。 */
export declare function parseNpmUrl(raw: string): {
    name: string;
    version: string;
} | null;
/** 读取一个链接：先走适配器，没有适配器就走通用 Fetch。 */
export declare function readPage(url: string, options: ReadPageOptions): Promise<PageDoc>;
/** 把读取结果拼成提示词里的事实段；失败项明确标注，禁止模型脑补。 */
export declare function formatPageSection(docs: PageDoc[], maxChars?: number): string;
export {};

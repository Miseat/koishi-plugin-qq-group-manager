/**
 * 模型调用层：OpenAI 兼容接口 与 Gemini 原生接口。
 *
 * 与旧实现的区别：
 * - 统一一次请求接口，支持 system/user 分开；
 * - 带图片时如果服务端返回 4xx（多数是模型不支持图片），自动降级为纯文本重试一次；
 * - 网络瞬断 / 双栈 IPv6 超时自动退避重试并兜底强制 IPv4；
 * - 输出统一清洗（去代码块 / 去前后空白），不在这里做长度截断。
 */
export interface ToolSchema {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: Record<string, any>;
    };
}
export interface ToolCall {
    id: string;
    name: string;
    arguments: string;
}
export interface ChatMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string | null;
    images?: string[];
    tool_calls?: Array<{
        id: string;
        type: 'function';
        function: {
            name: string;
            arguments: string;
        };
    }>;
    tool_call_id?: string;
    name?: string;
}
export interface ChatRequest {
    system: string;
    user: string;
    /** 可选多轮消息历史；传入时优先使用 messages（system 仍作为系统提示词） */
    messages?: ChatMessage[];
    /** 可选工具声明（OpenAI function calling 格式，Gemini 自动转换） */
    tools?: ToolSchema[];
    /** 工具选择策略 */
    toolChoice?: 'auto' | 'none' | 'required';
    images?: string[];
    temperature?: number;
    maxTokens?: number;
    timeoutMs?: number;
    /** 覆盖默认 aiModel（例如自动归纳用更便宜的模型） */
    model?: string;
    /** 后台轻量任务（审核/记忆归纳/反思）关闭推理模型默认高思考链，节省输出思考 token */
    disableThinking?: boolean;
}
export interface ChatResult {
    ok: boolean;
    text?: string;
    /** 模型返回的工具调用列表（非空时即使 text 为空也算 ok:true） */
    toolCalls?: ToolCall[];
    error?: string;
    status?: number;
    /** 是否因为图片被拒而发生了降级重试 */
    degradedToText?: boolean;
    /** 是否因为模型不支持 tools 而降级为普通对话 */
    degradedFromTools?: boolean;
    /** 服务端 token 用量（OpenAI: usage；Gemini: usageMetadata） */
    usage?: any;
    /** 停止原因：length 表示被 max_tokens / 上下文上限截断；tool_calls 表示调用工具 */
    finishReason?: string;
    /** 本次调用发生的网络重试次数（不含工具/图片降级） */
    retries?: number;
}
export interface JsonRequestResponse {
    ok: boolean;
    status: number;
    statusText: string;
    payload: any;
}
export interface ChatProviderOptions {
    /** 可重试图态下的退避毫秒列表，默认 [300, 800] */
    retryDelaysMs?: number[];
    /** 可选自定义 IPv4 POST 请求器（测试注入或替换默认 node:https IPv4 请求） */
    ipv4Request?: (url: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<JsonRequestResponse>;
}
export interface ProviderConfig {
    aiProvider?: string;
    aiApiKey?: string;
    aiBaseUrl?: string;
    aiModel?: string;
    aiTemperature?: number;
    aiMaxOutputTokens?: number;
    aiRequestTimeoutSeconds?: number;
}
export declare class ChatProvider {
    private config;
    private logger?;
    private options;
    /** 一旦确认当前模型不支持图片，后续直接跳过图片，避免每次都白跑一次 400 */
    private visionUnsupported;
    /** 一旦确认当前模型不支持 tools/function calling，后续自动降级普通对话 */
    private toolsUnsupported;
    /** 推理模型如果在小预算下被截断，记住一个更大的下限，后续不再重复踩坑 */
    private minMaxTokens;
    /** 不接受 `thinking: { type: 'disabled' }` 参数的 `base|model` 集合，探测一次后自动省略 */
    private thinkingUnsupportedModels;
    constructor(config: ProviderConfig, logger?: any, options?: ChatProviderOptions);
    private postJson;
    private get apiKey();
    private get model();
    private get timeoutMs();
    chat(request: ChatRequest): Promise<ChatResult>;
    private buildOpenAiMessages;
    private callOpenAi;
    private buildGeminiContents;
    private callGemini;
}

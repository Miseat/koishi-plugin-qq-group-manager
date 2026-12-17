/**
 * 模型调用层：OpenAI 兼容接口 与 Gemini 原生接口。
 *
 * 与旧实现的区别：
 * - 统一一次请求接口，支持 system/user 分开；
 * - 带图片时如果服务端返回 4xx（多数是模型不支持图片），自动降级为纯文本重试一次；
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
    function: { name: string; arguments: string };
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

function stripFence(text: string): string {
  return String(text || '')
    .replace(/^\s*```[a-zA-Z0-9_-]*\s*\n?/, '')
    .replace(/\n?\s*```\s*$/, '')
    .trim();
}

export class ChatProvider {
  /** 一旦确认当前模型不支持图片，后续直接跳过图片，避免每次都白跑一次 400 */
  private visionUnsupported = false;
  /** 一旦确认当前模型不支持 tools/function calling，后续自动降级普通对话 */
  private toolsUnsupported = false;
  /** 推理模型如果在小预算下被截断，记住一个更大的下限，后续不再重复踩坑 */
  private minMaxTokens = 0;
  /** 不接受 `thinking: { type: 'disabled' }` 参数的 `base|model` 集合，探测一次后自动省略 */
  private thinkingUnsupportedModels = new Set<string>();

  constructor(private config: ProviderConfig, private logger?: any) {}

  private get apiKey(): string {
    return String(this.config.aiApiKey ?? '').trim();
  }

  private get model(): string {
    return String(this.config.aiModel ?? '').trim();
  }

  private get timeoutMs(): number {
    const seconds = Number(this.config.aiRequestTimeoutSeconds ?? 20);
    return Math.max(5, Math.min(120, Number.isFinite(seconds) ? seconds : 20)) * 1000;
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    if (!this.apiKey) return { ok: false, error: 'AI 未配置 apiKey' };
    if (!this.model && !String(request.model || '').trim()) return { ok: false, error: 'AI 未配置 model' };

    const provider = String(this.config.aiProvider ?? 'openai-compatible');
    const requested = (request.images ?? []).filter((item) => /^data:image\//i.test(item) || /^https?:\/\//i.test(item));
    const images = this.visionUnsupported ? [] : requested;
    const useTools = !this.toolsUnsupported && Array.isArray(request.tools) && request.tools.length > 0;
    const effectiveReq: ChatRequest = useTools
      ? request
      : { ...request, tools: undefined, toolChoice: undefined };

    let result = provider === 'gemini'
      ? await this.callGemini(effectiveReq, images)
      : await this.callOpenAi(effectiveReq, images);

    if (result.ok) {
      return {
        ...result,
        text: result.text ? stripFence(result.text) : '',
        degradedFromTools: !useTools && Array.isArray(request.tools) && request.tools.length > 0 ? true : undefined,
      };
    }

    // 工具调用被拒绝时，自动降级为无 tools 重试一次
    if (useTools) {
      const errorText = String(result.error || '');
      const toolRejected = (result.status === 400 || result.status === 422 || result.status === 501)
        && /tool|function|unsupported|not support|invalid.*param|unknown field/i.test(errorText);
      if (toolRejected) {
        this.toolsUnsupported = true;
        this.logger?.warn?.(
          `[ai] 当前模型不支持 tools(${result.status ?? '?'})，后续自动降级普通对话: ${errorText}`,
        );
        const noToolReq: ChatRequest = {
          ...request,
          tools: undefined,
          toolChoice: undefined,
          messages: undefined,
        };
        const fallback = provider === 'gemini'
          ? await this.callGemini(noToolReq, images)
          : await this.callOpenAi(noToolReq, images);
        if (fallback.ok) {
          return {
            ...fallback,
            text: fallback.text ? stripFence(fallback.text) : '',
            degradedFromTools: true,
          };
        }
        result = fallback;
      }
    }

    if (images.length) {
      const errorText = String(result.error || '');
      const rejected = result.status === 400
        || result.status === 422
        || /image|vision|multimodal/i.test(errorText);

      if (rejected) {
        // 「格式不对」和「模型不支持视觉」是两件事，必须分开处理。
        // 前者只跳过这一次，后者才记进 visionUnsupported。
        const formatProblem = /unsupported image|invalid image|image format|must be|one of the following formats|too large|dimension/i.test(errorText);
        if (!formatProblem) {
          this.visionUnsupported = true;
          this.logger?.warn?.(
            `[ai] 模型不支持图片(${result.status ?? '?'})，后续自动跳过图片: ${errorText}`,
          );
        } else {
          this.logger?.warn?.(
            `[ai] 本次图片格式不被接受(${result.status ?? '?'})，仅跳过本次，不影响后续: ${errorText}`,
          );
        }

        const fallback = provider === 'gemini'
          ? await this.callGemini(effectiveReq, [])
          : await this.callOpenAi(effectiveReq, []);
        if (fallback.ok) return { ...fallback, text: fallback.text ? stripFence(fallback.text) : '', degradedToText: true };
        return fallback;
      }
    }
    return result;
  }

  private buildOpenAiMessages(request: ChatRequest, images: string[]): any[] {
    const out: any[] = [];
    if (request.system) out.push({ role: 'system', content: request.system });

    if (Array.isArray(request.messages) && request.messages.length > 0) {
      let attachedImages = false;
      for (const msg of request.messages) {
        if (msg.role === 'system') continue;
        if (msg.role === 'user') {
          const msgImages = !attachedImages
            ? (msg.images?.length ? (this.visionUnsupported ? [] : msg.images) : images)
            : [];
          if (msgImages.length) {
            attachedImages = true;
            const parts: any[] = [{ type: 'text', text: String(msg.content || '') }];
            for (const url of msgImages) parts.push({ type: 'image_url', image_url: { url } });
            out.push({ role: 'user', content: parts });
          } else {
            out.push({ role: 'user', content: String(msg.content || '') });
          }
          continue;
        }
        if (msg.role === 'assistant') {
          const item: any = { role: 'assistant', content: msg.content ?? null };
          if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) item.tool_calls = msg.tool_calls;
          out.push(item);
          continue;
        }
        if (msg.role === 'tool') {
          out.push({
            role: 'tool',
            tool_call_id: msg.tool_call_id || '',
            content: String(msg.content || ''),
          });
        }
      }
      return out;
    }

    const content: any[] = [{ type: 'text', text: request.user }];
    for (const url of images) content.push({ type: 'image_url', image_url: { url } });
    out.push({ role: 'user', content: images.length ? content : request.user });
    return out;
  }

  private async callOpenAi(
    request: ChatRequest,
    images: string[],
    options: { maxTokens?: number; retried?: boolean; withoutThinkingControl?: boolean } = {},
  ): Promise<ChatResult> {
    const base = String(this.config.aiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = String(request.model || this.model).trim();
    const modelKey = `${base}|${model}`;
    const maxTokens = Math.max(
      options.maxTokens ?? request.maxTokens ?? this.config.aiMaxOutputTokens ?? 400,
      this.minMaxTokens,
    );

    const body: any = {
      model,
      temperature: request.temperature ?? this.config.aiTemperature ?? 0.8,
      max_tokens: maxTokens,
      messages: this.buildOpenAiMessages(request, images),
    };
    const sentThinking = Boolean(
      request.disableThinking
      && !options.withoutThinkingControl
      && !this.thinkingUnsupportedModels.has(modelKey),
    );
    if (sentThinking) {
      body.thinking = { type: 'disabled' };
    }
    if (Array.isArray(request.tools) && request.tools.length) {
      body.tools = request.tools;
      if (request.toolChoice) body.tool_choice = request.toolChoice;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? this.timeoutMs);
    try {
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const payload: any = await response.json().catch(() => ({}));
      if (!response.ok) {
        const errMsg = payload?.error?.message || response.statusText || `HTTP ${response.status}`;
        if (
          sentThinking
          && (response.status === 400 || response.status === 422)
          && /thinking|reasoning|unknown|unrecognized|invalid|unsupported|extra/i.test(String(errMsg))
        ) {
          this.thinkingUnsupportedModels.add(modelKey);
          this.logger?.info?.(`[ai] 模型 ${model} 不支持 thinking 开关(${response.status})，后续自动省略`);
          return this.callOpenAi(request, images, { ...options, withoutThinkingControl: true });
        }
        return {
          ok: false,
          status: response.status,
          error: errMsg,
        };
      }
      const message = payload?.choices?.[0]?.message || {};
      const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const toolCalls: ToolCall[] = rawCalls
        .map((item: any, idx: number) => ({
          id: String(item?.id || `call_${idx + 1}`),
          name: String(item?.function?.name || ''),
          arguments: typeof item?.function?.arguments === 'string'
            ? item.function.arguments
            : JSON.stringify(item?.function?.arguments ?? {}),
        }))
        .filter((item: ToolCall) => Boolean(item.name));

      const raw = message.content;
      let text = '';
      if (typeof raw === 'string') {
        text = raw;
      } else if (Array.isArray(raw)) {
        text = raw.map((item: any) => item?.text || '').join('');
      }

      if (toolCalls.length) {
        return {
          ok: true,
          text,
          toolCalls,
          status: response.status,
          usage: payload?.usage,
          finishReason: payload?.choices?.[0]?.finish_reason || 'tool_calls',
        };
      }

      if (!text.trim()) {
        const finish = payload?.choices?.[0]?.finish_reason;
        // 推理模型会把 token 先花在 reasoning 上：预算太小会正文为空、finish=length。
        // 这里自动放大预算重试一次，避免"该回的不回"。
        if (finish === 'length' && !options.retried) {
          const bigger = Math.max(1600, maxTokens * 3);
          this.logger?.warn?.(`[ai] 输出被截断(finish=length, max_tokens=${maxTokens})，用 ${bigger} 重试一次`);
          const retried = await this.callOpenAi(request, images, { maxTokens: bigger, retried: true });
          if (retried.ok) this.minMaxTokens = Math.max(this.minMaxTokens, bigger);
          return retried;
        }
        // 兼容：把 reasoning_content 里的 JSON 捞出来（主要给 two-stage 判定用）
        const reasoning = String(message.reasoning_content || '');
        const jsonLike = reasoning.match(/\{[\s\S]*\}/);
        if (jsonLike) text = jsonLike[0];
      }
      if (!text.trim()) {
        return {
          ok: false,
          status: response.status,
          error: `模型返回空内容(finish=${payload?.choices?.[0]?.finish_reason || 'unknown'})`,
        };
      }
      return {
        ok: true,
        text,
        status: response.status,
        usage: payload?.usage,
        finishReason: payload?.choices?.[0]?.finish_reason,
      };
    } catch (error: any) {
      const aborted = error?.name === 'AbortError';
      return { ok: false, error: aborted ? '请求超时' : `请求失败: ${String(error?.message || error)}` };
    } finally {
      clearTimeout(timer);
    }
  }

  private buildGeminiContents(request: ChatRequest, images: string[]): any[] {
    if (Array.isArray(request.messages) && request.messages.length > 0) {
      const contents: any[] = [];
      let attachedImages = false;
      for (const msg of request.messages) {
        if (msg.role === 'system') continue;
        if (msg.role === 'user') {
          const parts: any[] = [{ text: String(msg.content || '') }];
          const msgImages = !attachedImages
            ? (msg.images?.length ? (this.visionUnsupported ? [] : msg.images) : images)
            : [];
          if (msgImages.length) {
            attachedImages = true;
            for (const url of msgImages) {
              const match = /^data:(image\/[^;]+);base64,(.*)$/i.exec(url);
              if (match) parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
            }
          }
          contents.push({ role: 'user', parts });
          continue;
        }
        if (msg.role === 'assistant') {
          const parts: any[] = [];
          if (msg.content) parts.push({ text: msg.content });
          if (Array.isArray(msg.tool_calls)) {
            for (const call of msg.tool_calls) {
              let args: any = {};
              try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = {}; }
              parts.push({ functionCall: { name: call.function.name, args } });
            }
          }
          if (parts.length) contents.push({ role: 'model', parts });
          continue;
        }
        if (msg.role === 'tool') {
          contents.push({
            role: 'user',
            parts: [{
              functionResponse: {
                name: msg.name || 'tool',
                response: { result: String(msg.content || '') },
              },
            }],
          });
        }
      }
      return contents;
    }

    const parts: any[] = [{ text: request.user }];
    for (const url of images) {
      const match = /^data:(image\/[^;]+);base64,(.*)$/i.exec(url);
      if (match) parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
    }
    return [{ role: 'user', parts }];
  }

  private async callGemini(request: ChatRequest, images: string[]): Promise<ChatResult> {
    const rawBase = String(this.config.aiBaseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const base = /\/v\d/i.test(rawBase) ? rawBase : `${rawBase}/v1beta`;
    const model = String(request.model || this.model).trim();
    const endpoint = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

    const body: any = {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: this.buildGeminiContents(request, images),
      generationConfig: {
        temperature: request.temperature ?? this.config.aiTemperature ?? 0.8,
        maxOutputTokens: request.maxTokens ?? this.config.aiMaxOutputTokens ?? 400,
      },
    };
    if (Array.isArray(request.tools) && request.tools.length) {
      body.tools = [{
        functionDeclarations: request.tools.map((t) => ({
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.parameters,
        })),
      }];
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? this.timeoutMs);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const payload: any = await response.json().catch(() => ({}));
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          error: payload?.error?.message || response.statusText || `HTTP ${response.status}`,
        };
      }
      const parts: any[] = payload?.candidates?.[0]?.content?.parts ?? [];
      const toolCalls: ToolCall[] = [];
      let text = '';
      parts.forEach((item: any, idx: number) => {
        if (item?.text) text += item.text;
        if (item?.functionCall?.name) {
          toolCalls.push({
            id: `gemini_call_${idx + 1}`,
            name: String(item.functionCall.name),
            arguments: JSON.stringify(item.functionCall.args ?? {}),
          });
        }
      });
      if (toolCalls.length) {
        return {
          ok: true,
          text: text.trim(),
          toolCalls,
          status: response.status,
          usage: payload?.usageMetadata,
          finishReason: payload?.candidates?.[0]?.finishReason || 'tool_calls',
        };
      }
      if (!text.trim()) return { ok: false, status: response.status, error: 'Gemini 返回空内容' };
      return {
        ok: true,
        text: text.trim(),
        status: response.status,
        usage: payload?.usageMetadata,
        finishReason: payload?.candidates?.[0]?.finishReason,
      };
    } catch (error: any) {
      const aborted = error?.name === 'AbortError';
      return { ok: false, error: aborted ? '请求超时' : `请求失败: ${String(error?.message || error)}` };
    } finally {
      clearTimeout(timer);
    }
  }
}

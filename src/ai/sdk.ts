/**
 * qqgm SDK v1（方案 A：运行时在主插件里，包/类型可独立）。
 *
 * 目标：以后表情、监控、风格、私聊等附属插件只依赖这个稳定契约，
 * 不再需要改主插件。旧扩展点（qqgmAiHooks / qqgmAiRuntime）全部保留。
 *
 * 对外：
 *   ctx.root.get('qqgmSdk')
 *     .hooks       提示词/过滤器/afterReply/人设/上下文挤出
 *     .events      强类型事件总线（进程级稳定）
 *     .storage     命名空间 KV（data/qqgm-sdk/<namespace>.json）
 *     .telemetry   { emit(event, payload) }
 *     .config      主插件配置（只读）
 *     .logger
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export type QqgmEventHandler = (payload: any) => void;

const EVENT_BUS_KEY = Symbol.for('qqgm.sdk.events');
const SDK_KEY = Symbol.for('qqgm.sdk');

/** 进程级事件总线：主插件重载后监听器不丢。 */
export class QqgmEventBus {
  private handlers = new Map<string, Set<QqgmEventHandler>>();
  private logger: any;

  setLogger(logger: any): void {
    if (logger) this.logger = logger;
  }

  on(event: string, handler: QqgmEventHandler): () => void {
    if (!event || typeof handler !== 'function') return () => {};
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => this.off(event, handler);
  }

  off(event: string, handler: QqgmEventHandler): void {
    const set = this.handlers.get(event);
    if (!set) return;
    set.delete(handler);
    if (!set.size) this.handlers.delete(event);
  }

  emit(event: string, payload: any = {}): void {
    const set = this.handlers.get(event);
    if (!set || !set.size) return;
    for (const handler of [...set]) {
      try {
        handler(payload);
      } catch (error) {
        this.logger?.warn?.(`[sdk:events] ${event} 处理失败: ${String(error)}`);
      }
    }
  }

  count(event?: string): number {
    if (event) return this.handlers.get(event)?.size || 0;
    let total = 0;
    for (const set of this.handlers.values()) total += set.size;
    return total;
  }
}

export function getSharedEventBus(): QqgmEventBus {
  const store = globalThis as any;
  if (!store[EVENT_BUS_KEY]) store[EVENT_BUS_KEY] = new QqgmEventBus();
  return store[EVENT_BUS_KEY];
}

function safeName(name: string): string {
  return String(name || '')
    .split(/[\\/]+/)
    .map((part) => part.replace(/[^\w.-]+/g, '_').replace(/^\.+/, ''))
    .filter(Boolean)
    .join('/');
}

/** 单个命名空间的 JSON KV；同步写，适合低频配置/状态。 */
export class NamespacedStorage {
  private data: Record<string, any> | null = null;

  constructor(private readonly file: string) {}

  private load(): Record<string, any> {
    if (this.data) return this.data;
    try {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      this.data = {};
    }
    return this.data as Record<string, any>;
  }

  private flush(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data || {}, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      /* 存储失败不能影响主流程 */
    }
  }

  get<T = any>(key: string, fallback?: T): T {
    const data = this.load();
    return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : (fallback as T);
  }

  set(key: string, value: any): void {
    const data = this.load();
    data[key] = value;
    this.flush();
  }

  delete(key: string): void {
    const data = this.load();
    delete data[key];
    this.flush();
  }

  all(): Record<string, any> {
    return { ...this.load() };
  }

  clear(): void {
    this.data = {};
    this.flush();
  }
}

export class QqgmStorage {
  private cache = new Map<string, NamespacedStorage>();

  constructor(private readonly baseDir: string) {}

  namespace(name: string): NamespacedStorage {
    const key = safeName(name) || 'default';
    let item = this.cache.get(key);
    if (!item) {
      item = new NamespacedStorage(path.join(this.baseDir, 'data', 'qqgm-sdk', `${key}.json`));
      this.cache.set(key, item);
    }
    return item;
  }
}

export interface QqgmSdk {
  readonly version: string;
  readonly hooks: any;
  readonly events: QqgmEventBus;
  readonly storage: QqgmStorage;
  readonly telemetry: { emit: (event: string, payload?: any) => void };
  readonly config: any;
  readonly logger: any;
  /** 复用主插件的模型调用（私聊等附属插件用） */
  chat(request: any): Promise<any>;
  /** 复用主插件的图片解析链路（含引用图片与 get_msg 回查） */
  images(session: any): Promise<string[]>;
  /** 复用主插件的消息渲染链路（含卡片/小程序、引用原文、合并转发） */
  renderSession?(session: any): Promise<any>;
  /** 受控回滚一条 Agent 决策（WebUI / 外部插件调用） */
  rollbackDecision(decisionId: string, options?: {
    groupId?: string;
    operatorId?: string;
    operatorName?: string;
    reason?: string;
  }): Promise<any>;
  /** 受控撤回一条指定消息（WebUI 一键撤回调用） */
  recallMessage(groupId: string, messageId: string, options?: {
    decisionId?: string;
    operatorId?: string;
    reason?: string;
  }): Promise<any>;
  /** 决策/结果/策略存储（优先 qqgm-sqlite，未安装时自动回落主插件内置存储） */
  readonly agentStore: any;
}

/**
 * 进程级门面：外部插件拿到的始终是同一个对象，主插件重载只换 current。
 */
export class QqgmSdkFacade implements QqgmSdk {
  readonly version = '1.0.0';
  readonly events = getSharedEventBus();
  private current: any = null;
  private storageCache: { base: string; storage: QqgmStorage } | null = null;
  readonly telemetry = {
    emit: (event: string, payload: any = {}) => this.events.emit(event, payload),
  };

  bind(service: any): void {
    this.current = service;
    this.events.setLogger(service?._logger);
  }

  unbind(service: any): void {
    if (this.current === service) this.current = null;
  }

  get hooks(): any {
    return this.current?.ai?.hooks || null;
  }

  get config(): any {
    return this.current?.config || {};
  }

  get logger(): any {
    return this.current?._logger || console;
  }

  get storage(): QqgmStorage {
    const base = String(this.current?.ctx?.baseDir || process.cwd());
    if (!this.storageCache || this.storageCache.base !== base) {
      this.storageCache = { base, storage: new QqgmStorage(base) };
    }
    return this.storageCache.storage;
  }

  chat(request: any): Promise<any> {
    if (!this.current?.ai || typeof this.current.ai.chat !== 'function') {
      return Promise.resolve({ ok: false, text: '', error: 'qqgm service not loaded' });
    }
    return this.current.ai.chat(request);
  }

  images(session: any): Promise<string[]> {
    if (!this.current?.ai || typeof this.current.ai.resolveSessionImages !== 'function') {
      return Promise.resolve([]);
    }
    return this.current.ai.resolveSessionImages(session);
  }

  renderSession(session: any): Promise<any> {
    if (!this.current?.ai || typeof this.current.ai.renderSession !== 'function') {
      return Promise.resolve(null);
    }
    return this.current.ai.renderSession(session);
  }

  emit(event: string, payload: any = {}): void {
    this.events.emit(event, payload);
  }

  rollbackDecision(decisionId: string, options: {
    groupId?: string;
    operatorId?: string;
    operatorName?: string;
    reason?: string;
  } = {}): Promise<any> {
    if (!this.current || typeof this.current.rollbackDecision !== 'function') {
      return Promise.resolve({ ok: false, message: '主插件未就绪，无法执行回滚' });
    }
    return this.current.rollbackDecision(decisionId, options);
  }

  recallMessage(groupId: string, messageId: string, options: {
    decisionId?: string;
    operatorId?: string;
    reason?: string;
  } = {}): Promise<any> {
    if (!this.current || typeof this.current.recallMessageById !== 'function') {
      return Promise.resolve({ ok: false, message: '主插件未就绪，无法执行撤回' });
    }
    return this.current.recallMessageById(groupId, messageId, options);
  }

  get agentStore(): any {
    if (!this.current || typeof this.current.getAgentStore !== 'function') return null;
    return this.current.getAgentStore();
  }
}

export function getSdkFacade(): QqgmSdkFacade {
  const store = globalThis as any;
  if (!store[SDK_KEY]) store[SDK_KEY] = new QqgmSdkFacade();
  return store[SDK_KEY];
}

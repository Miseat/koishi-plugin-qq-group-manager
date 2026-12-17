"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.QqgmSdkFacade = exports.QqgmStorage = exports.NamespacedStorage = exports.QqgmEventBus = void 0;
exports.getSharedEventBus = getSharedEventBus;
exports.getSdkFacade = getSdkFacade;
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
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const EVENT_BUS_KEY = Symbol.for('qqgm.sdk.events');
const SDK_KEY = Symbol.for('qqgm.sdk');
/** 进程级事件总线：主插件重载后监听器不丢。 */
class QqgmEventBus {
    handlers = new Map();
    logger;
    setLogger(logger) {
        if (logger)
            this.logger = logger;
    }
    on(event, handler) {
        if (!event || typeof handler !== 'function')
            return () => { };
        let set = this.handlers.get(event);
        if (!set) {
            set = new Set();
            this.handlers.set(event, set);
        }
        set.add(handler);
        return () => this.off(event, handler);
    }
    off(event, handler) {
        const set = this.handlers.get(event);
        if (!set)
            return;
        set.delete(handler);
        if (!set.size)
            this.handlers.delete(event);
    }
    emit(event, payload = {}) {
        const set = this.handlers.get(event);
        if (!set || !set.size)
            return;
        for (const handler of [...set]) {
            try {
                handler(payload);
            }
            catch (error) {
                this.logger?.warn?.(`[sdk:events] ${event} 处理失败: ${String(error)}`);
            }
        }
    }
    count(event) {
        if (event)
            return this.handlers.get(event)?.size || 0;
        let total = 0;
        for (const set of this.handlers.values())
            total += set.size;
        return total;
    }
}
exports.QqgmEventBus = QqgmEventBus;
function getSharedEventBus() {
    const store = globalThis;
    if (!store[EVENT_BUS_KEY])
        store[EVENT_BUS_KEY] = new QqgmEventBus();
    return store[EVENT_BUS_KEY];
}
function safeName(name) {
    return String(name || '')
        .split(/[\\/]+/)
        .map((part) => part.replace(/[^\w.-]+/g, '_').replace(/^\.+/, ''))
        .filter(Boolean)
        .join('/');
}
/** 单个命名空间的 JSON KV；同步写，适合低频配置/状态。 */
class NamespacedStorage {
    file;
    data = null;
    constructor(file) {
        this.file = file;
    }
    load() {
        if (this.data)
            return this.data;
        try {
            this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        }
        catch {
            this.data = {};
        }
        return this.data;
    }
    flush() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            const tmp = `${this.file}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(this.data || {}, null, 2), 'utf8');
            fs.renameSync(tmp, this.file);
        }
        catch {
            /* 存储失败不能影响主流程 */
        }
    }
    get(key, fallback) {
        const data = this.load();
        return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : fallback;
    }
    set(key, value) {
        const data = this.load();
        data[key] = value;
        this.flush();
    }
    delete(key) {
        const data = this.load();
        delete data[key];
        this.flush();
    }
    all() {
        return { ...this.load() };
    }
    clear() {
        this.data = {};
        this.flush();
    }
}
exports.NamespacedStorage = NamespacedStorage;
class QqgmStorage {
    baseDir;
    cache = new Map();
    constructor(baseDir) {
        this.baseDir = baseDir;
    }
    namespace(name) {
        const key = safeName(name) || 'default';
        let item = this.cache.get(key);
        if (!item) {
            item = new NamespacedStorage(path.join(this.baseDir, 'data', 'qqgm-sdk', `${key}.json`));
            this.cache.set(key, item);
        }
        return item;
    }
}
exports.QqgmStorage = QqgmStorage;
/**
 * 进程级门面：外部插件拿到的始终是同一个对象，主插件重载只换 current。
 */
class QqgmSdkFacade {
    version = '1.0.0';
    events = getSharedEventBus();
    current = null;
    storageCache = null;
    telemetry = {
        emit: (event, payload = {}) => this.events.emit(event, payload),
    };
    bind(service) {
        this.current = service;
        this.events.setLogger(service?._logger);
    }
    unbind(service) {
        if (this.current === service)
            this.current = null;
    }
    get hooks() {
        return this.current?.ai?.hooks || null;
    }
    get config() {
        return this.current?.config || {};
    }
    get logger() {
        return this.current?._logger || console;
    }
    get storage() {
        const base = String(this.current?.ctx?.baseDir || process.cwd());
        if (!this.storageCache || this.storageCache.base !== base) {
            this.storageCache = { base, storage: new QqgmStorage(base) };
        }
        return this.storageCache.storage;
    }
    chat(request) {
        if (!this.current?.ai || typeof this.current.ai.chat !== 'function') {
            return Promise.resolve({ ok: false, text: '', error: 'qqgm service not loaded' });
        }
        return this.current.ai.chat(request);
    }
    images(session) {
        if (!this.current?.ai || typeof this.current.ai.resolveSessionImages !== 'function') {
            return Promise.resolve([]);
        }
        return this.current.ai.resolveSessionImages(session);
    }
    renderSession(session) {
        if (!this.current?.ai || typeof this.current.ai.renderSession !== 'function') {
            return Promise.resolve(null);
        }
        return this.current.ai.renderSession(session);
    }
    emit(event, payload = {}) {
        this.events.emit(event, payload);
    }
    rollbackDecision(decisionId, options = {}) {
        if (!this.current || typeof this.current.rollbackDecision !== 'function') {
            return Promise.resolve({ ok: false, message: '主插件未就绪，无法执行回滚' });
        }
        return this.current.rollbackDecision(decisionId, options);
    }
    recallMessage(groupId, messageId, options = {}) {
        if (!this.current || typeof this.current.recallMessageById !== 'function') {
            return Promise.resolve({ ok: false, message: '主插件未就绪，无法执行撤回' });
        }
        return this.current.recallMessageById(groupId, messageId, options);
    }
    get agentStore() {
        if (!this.current || typeof this.current.getAgentStore !== 'function')
            return null;
        return this.current.getAgentStore();
    }
}
exports.QqgmSdkFacade = QqgmSdkFacade;
function getSdkFacade() {
    const store = globalThis;
    if (!store[SDK_KEY])
        store[SDK_KEY] = new QqgmSdkFacade();
    return store[SDK_KEY];
}

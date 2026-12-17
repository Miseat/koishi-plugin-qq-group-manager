"use strict";
/**
 * 主插件对外暴露的运行时门面（进程级单例）。
 *
 * 为什么需要它：
 * - 外部插件（qqgm-private 等）会 `ctx.root.get('qqgmAiRuntime')` 之后长期持有该对象；
 * - 如果每次主插件重载都 `set` 一个全新的 `{ config, hooks, chat }` 快照，
 *   外部插件手里的旧快照就永远指向已经销毁的引擎：配置不更新、钩子对不上、
 *   chat() 走旧实例；
 * - 这里改成稳定的门面对象，重载只是把 `current` 指针换到新服务，
 *   外部插件持有的引用不变，读到的 config / hooks / chat 永远是最新的。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.AiRuntimeFacade = void 0;
exports.getAiRuntimeFacade = getAiRuntimeFacade;
const hooks_1 = require("./hooks");
const SHARED_RUNTIME = Symbol.for('qqgm.ai-runtime-facade');
class AiRuntimeFacade {
    /** 当前存活的主插件服务；主插件卸载后为 null。 */
    current = null;
    bind(service) {
        this.current = service;
    }
    unbind(service) {
        if (this.current === service)
            this.current = null;
    }
    get config() {
        return this.current ? this.current.config : {};
    }
    get hooks() {
        const live = this.current && this.current.ai && this.current.ai.hooks;
        // 服务不在时也返回共享注册表，避免外部插件拿到 null 后直接崩掉。
        return live || (0, hooks_1.getSharedAiHooks)();
    }
    chat(request) {
        if (!this.current || !this.current.ai) {
            return Promise.resolve({ ok: false, text: '', error: 'qqgm service not loaded' });
        }
        return this.current.ai.chat(request);
    }
    /** 把一条消息（含引用消息）里的图片解析成 data URL（私聊插件复用主插件的视觉链路） */
    images(session) {
        if (!this.current || !this.current.ai
            || typeof this.current.ai.resolveSessionImages !== 'function') {
            return Promise.resolve([]);
        }
        return this.current.ai.resolveSessionImages(session);
    }
    /** 渲染消息正文、卡片/小程序、引用原文与合并转发内容（供私聊等外部插件复用） */
    renderSession(session) {
        if (!this.current || !this.current.ai
            || typeof this.current.ai.renderSession !== 'function') {
            return Promise.resolve(null);
        }
        return this.current.ai.renderSession(session);
    }
}
exports.AiRuntimeFacade = AiRuntimeFacade;
function getAiRuntimeFacade() {
    const store = globalThis;
    let facade = store[SHARED_RUNTIME];
    if (!facade) {
        facade = new AiRuntimeFacade();
        store[SHARED_RUNTIME] = facade;
    }
    return facade;
}

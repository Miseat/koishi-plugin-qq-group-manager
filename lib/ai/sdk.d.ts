export type QqgmEventHandler = (payload: any) => void;
/** 进程级事件总线：主插件重载后监听器不丢。 */
export declare class QqgmEventBus {
    private handlers;
    private logger;
    setLogger(logger: any): void;
    on(event: string, handler: QqgmEventHandler): () => void;
    off(event: string, handler: QqgmEventHandler): void;
    emit(event: string, payload?: any): void;
    count(event?: string): number;
}
export declare function getSharedEventBus(): QqgmEventBus;
/** 单个命名空间的 JSON KV；同步写，适合低频配置/状态。 */
export declare class NamespacedStorage {
    private readonly file;
    private data;
    constructor(file: string);
    private load;
    private flush;
    get<T = any>(key: string, fallback?: T): T;
    set(key: string, value: any): void;
    delete(key: string): void;
    all(): Record<string, any>;
    clear(): void;
}
export declare class QqgmStorage {
    private readonly baseDir;
    private cache;
    constructor(baseDir: string);
    namespace(name: string): NamespacedStorage;
}
export interface QqgmSdk {
    readonly version: string;
    readonly hooks: any;
    readonly events: QqgmEventBus;
    readonly storage: QqgmStorage;
    readonly telemetry: {
        emit: (event: string, payload?: any) => void;
    };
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
export declare class QqgmSdkFacade implements QqgmSdk {
    readonly version = "1.0.0";
    readonly events: QqgmEventBus;
    private current;
    private storageCache;
    readonly telemetry: {
        emit: (event: string, payload?: any) => void;
    };
    bind(service: any): void;
    unbind(service: any): void;
    get hooks(): any;
    get config(): any;
    get logger(): any;
    get storage(): QqgmStorage;
    chat(request: any): Promise<any>;
    images(session: any): Promise<string[]>;
    renderSession(session: any): Promise<any>;
    emit(event: string, payload?: any): void;
    rollbackDecision(decisionId: string, options?: {
        groupId?: string;
        operatorId?: string;
        operatorName?: string;
        reason?: string;
    }): Promise<any>;
    recallMessage(groupId: string, messageId: string, options?: {
        decisionId?: string;
        operatorId?: string;
        reason?: string;
    }): Promise<any>;
    get agentStore(): any;
}
export declare function getSdkFacade(): QqgmSdkFacade;

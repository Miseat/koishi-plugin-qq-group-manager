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
    /** 复用主插件的图片解析链路 */
    images(session: any): Promise<string[]>;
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
    emit(event: string, payload?: any): void;
}
export declare function getSdkFacade(): QqgmSdkFacade;

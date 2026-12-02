export class SqliteMemoryStore {
    constructor(file: any);
    file: any;
    db: DatabaseSync;
    key(scope: any): {
        kind: string;
        id: string;
    };
    add(scope: any, { content, label, category }?: {}): string;
    commit(scope: any, { add, remove, label, category }?: {
        label?: string;
    }): string;
    render(scope: any): string;
    replaceFromMarkdown(scope: any, markdown: any): void;
    search(scope: any, keyword: any, limit?: number): import("node:sqlite").SQLOutputValue[];
    deleteByKeyword(scope: any, keyword: any): number;
    list(scope: any, { query, category, limit }?: {
        query?: string;
        category?: string;
        limit?: number;
    }): Record<string, import("node:sqlite").SQLOutputValue>[];
    update(id: any, { content, category }?: {}): boolean;
    remove(id: any): boolean;
    close(): void;
}
import { DatabaseSync } from "node:sqlite";

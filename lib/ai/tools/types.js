"use strict";
/**
 * 通用 Agent Tool 抽象与有界循环类型定义。
 *
 * 设计约束：零 Koishi 依赖，纯 TypeScript，未来脱离 Koishi 做独立 Agent 时可直接复用。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.toToolSchemas = toToolSchemas;
function toToolSchemas(tools) {
    return tools.map((tool) => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
        },
    }));
}

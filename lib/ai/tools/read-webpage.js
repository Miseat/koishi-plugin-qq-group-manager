"use strict";
/**
 * 通用多级抗反爬网页读取工具（read_webpage）。
 *
 * 设计原则：不靠堆砌站点硬编码，用通用机制覆盖绝大多数静态页、SPA 动态页和基础反爬页：
 * 1. 智能直连（完整现代浏览器头 + 首次 Set-Cookie 自动握手重试 + 正文/OG/JSON-LD/SPA 首屏元数据通用提取）
 * 2. 服务端 Fetch（仅在当前 API 环境支持时自动启用，不强绑特定模型厂商）
 * 3. 无头渲染代理（Jina Reader 严格短超时兜底，绝不拖死整轮工具预算）
 * 4. 快速失败与自救：遇到强反爬/登录墙秒级返回 `blocked` 与建议搜索词，让大模型在下一轮用 `web_search` 曲线救国。
 *
 * 保留既有 GitHub/npm 基础适配器作为轻量加速，不再为单站点堆砌特化脚本。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.selectRelevantChunks = selectRelevantChunks;
exports.extractStructuredMetadata = extractStructuredMetadata;
exports.readWebpageMulti = readWebpageMulti;
exports.createReadWebpageTool = createReadWebpageTool;
const pageread_1 = require("../pageread");
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const BLOCKED_CONTENT_RE = /(just a moment\.\.\.|enable javascript and cookies|cf-browser-verification|captcha|验证码|人机验证|安全验证|请先登录|登录后查看|访问受限|access denied|403 forbidden|robot check|请求过于频繁|风控)/i;
function isPrivateHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    if (!host)
        return true;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
        return true;
    if (host === '::1' || host === '[::1]')
        return true;
    if (/^(127|0|10)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host))
        return true;
    const m = /^172\.(\d{1,3})\./.exec(host);
    return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}
/** 按 focus 关键词对段落相关性打分，优先保留最相关内容而不是盲截前 N 字。 */
function selectRelevantChunks(content, focus, maxChars) {
    const cleaned = (0, pageread_1.cleanPageContent)(content);
    if (cleaned.length <= maxChars)
        return cleaned;
    const terms = String(focus || '')
        .toLowerCase()
        .split(/[\s,，。；;、/|]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2);
    if (!terms.length)
        return (0, pageread_1.clipByParagraph)(cleaned, maxChars).text;
    const paragraphs = cleaned.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    if (paragraphs.length <= 2)
        return (0, pageread_1.clipByParagraph)(cleaned, maxChars).text;
    const scored = paragraphs.map((text, index) => {
        const lower = text.toLowerCase();
        let score = index === 0 ? 1.5 : 0;
        for (const term of terms) {
            if (lower.includes(term))
                score += 3;
        }
        return { index, text, score };
    });
    const picked = [];
    let used = 0;
    for (const item of [...scored].sort((a, b) => b.score - a.score || a.index - b.index)) {
        if (used + item.text.length + 2 > maxChars && picked.length > 0)
            continue;
        picked.push({ index: item.index, text: item.text });
        used += item.text.length + 2;
        if (used >= maxChars * 0.92)
            break;
    }
    picked.sort((a, b) => a.index - b.index);
    return `${picked.map((p) => p.text).join('\n\n')}\n……（已按关注点「${focus}」筛选片段）`;
}
function decodeHtml(raw) {
    return String(raw || '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
}
/** 通用提取 HTML 中的结构化元数据（title / meta description / OG / JSON-LD），专门补强 SPA 页面。 */
function extractStructuredMetadata(html) {
    const titleMatch = /<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i.exec(html)
        || /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const title = titleMatch ? decodeHtml(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';
    const parts = [];
    const descMatch = /<meta\b[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i.exec(html)
        || /<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i.exec(html);
    if (descMatch?.[1]) {
        const desc = decodeHtml(descMatch[1]).replace(/\s+/g, ' ').trim();
        if (desc.length >= 10)
            parts.push(`页面摘要：${desc}`);
    }
    // 解析 JSON-LD（新闻、视频、商品、博客、百科等站点普遍自带）
    const ldRe = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    let ldCount = 0;
    while ((m = ldRe.exec(html)) !== null && ldCount < 2) {
        ldCount += 1;
        try {
            const obj = JSON.parse(m[1].trim());
            const items = Array.isArray(obj) ? obj : [obj];
            for (const item of items) {
                if (!item || typeof item !== 'object')
                    continue;
                const name = item.headline || item.name || '';
                const desc = item.description || item.articleBody || '';
                const author = typeof item.author === 'string' ? item.author : (item.author?.name || '');
                const date = item.datePublished || item.uploadDate || '';
                const line = [
                    name ? `标题：${String(name).slice(0, 120)}` : '',
                    author ? `作者：${String(author).slice(0, 60)}` : '',
                    date ? `时间：${String(date).slice(0, 20)}` : '',
                    desc ? `内容：${String(desc).slice(0, 800)}` : '',
                ].filter(Boolean).join('；');
                if (line)
                    parts.push(line);
            }
        }
        catch { /* ignore malformed json-ld */ }
    }
    return { title, summary: parts.join('\n') };
}
function extractCookieHeader(res) {
    try {
        if (typeof res?.headers?.getSetCookie === 'function') {
            const arr = res.headers.getSetCookie();
            if (Array.isArray(arr) && arr.length) {
                return arr.map((c) => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
            }
        }
        const raw = res?.headers?.get?.('set-cookie');
        if (raw) {
            return String(raw)
                .split(/,(?=\s*[A-Za-z0-9_-]+=)/)
                .map((c) => c.split(';')[0].trim())
                .filter(Boolean)
                .join('; ');
        }
    }
    catch { /* ignore */ }
    return '';
}
function buildSuggestedQueries(parsed) {
    const host = parsed.hostname.replace(/^www\./, '');
    const segs = parsed.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    const queries = [];
    if (segs.length) {
        queries.push(`site:${host} ${segs.slice(0, 3).join(' ')}`);
        const last = segs[segs.length - 1];
        if (last && last.length >= 4)
            queries.push(`${host} ${last}`);
    }
    else {
        queries.push(host);
    }
    return queries;
}
/** 通用智能直连：完整浏览器头 + Set-Cookie 自动握手重试 + 正文/元数据融合提取。 */
async function trySmartDirectFetch(parsed, timeoutMs, fetchImpl, signal) {
    const rawUrl = parsed.toString();
    const baseHeaders = {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: `${parsed.origin}/`,
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'Upgrade-Insecure-Requests': '1',
    };
    const doFetch = async (extraHeaders = {}) => {
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await fetchImpl(rawUrl, {
                headers: { ...baseHeaders, ...extraHeaders },
                redirect: 'follow',
                signal: controller.signal,
            });
        }
        finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        }
    };
    try {
        let res = await doFetch();
        // 通用会话握手：若首次返回 412/403 但下发了 Set-Cookie，带 Cookie 自动重试一次
        if ((res.status === 412 || res.status === 403) && res.headers) {
            const cookie = extractCookieHeader(res);
            if (cookie) {
                res = await doFetch({ Cookie: cookie });
            }
        }
        if (res.status === 401 || res.status === 403 || res.status === 412 || res.status === 429) {
            return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: `blocked-http-${res.status}` };
        }
        if (!res.ok) {
            return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: `direct-http-${res.status}` };
        }
        const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
        const rawText = await res.text();
        if (contentType.includes('application/json') || contentType.includes('text/plain') || contentType.includes('text/markdown')) {
            const cleaned = (0, pageread_1.cleanPageContent)(rawText);
            if (cleaned.length >= 20) {
                return { ok: true, title: rawUrl, url: rawUrl, kind: '文本/JSON', meta: '', content: cleaned };
            }
        }
        const meta = extractStructuredMetadata(rawText);
        const stripped = (0, pageread_1.cleanPageContent)(decodeHtml(rawText
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
            .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
            .replace(/<(nav|footer|header|aside|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
            .replace(/<\/(p|div|li|h[1-6]|tr|br|article|section)>/gi, '\n')
            .replace(/<[^>]+>/g, ' ')));
        const combined = [meta.summary, stripped].filter(Boolean).join('\n\n').trim();
        if (!combined || combined.length < 40) {
            return { ok: false, title: meta.title, url: rawUrl, kind: '网页', meta: '', content: '', reason: 'direct-empty-spa' };
        }
        if (combined.length < 600 && BLOCKED_CONTENT_RE.test(combined)) {
            return { ok: false, title: meta.title, url: rawUrl, kind: '网页', meta: '', content: '', reason: 'blocked' };
        }
        return { ok: true, title: meta.title || rawUrl, url: rawUrl, kind: '网页', meta: '', content: combined };
    }
    catch (error) {
        return {
            ok: false,
            title: '',
            url: rawUrl,
            kind: '网页',
            meta: '',
            content: '',
            reason: /abort/i.test(String(error?.name || error?.message || '')) ? 'direct-timeout' : `direct-error:${String(error?.message || error)}`,
        };
    }
}
/** 无头渲染代理（Jina Reader）：严格短超时，仅作为直连/服务端抓取拿不到动态正文时的兜底。 */
async function tryJinaReader(rawUrl, timeoutMs, fetchImpl, signal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetchImpl(`https://r.jina.ai/${rawUrl}`, {
            headers: {
                Accept: 'text/plain',
                'X-Return-Format': 'markdown',
                'User-Agent': BROWSER_UA,
            },
            signal: controller.signal,
        });
        if (res.status === 403 || res.status === 429) {
            return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: `jina-http-${res.status}` };
        }
        if (!res.ok) {
            return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: `jina-http-${res.status}` };
        }
        const text = (0, pageread_1.cleanPageContent)(await res.text());
        if (!text || text.length < 40) {
            return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: 'jina-empty' };
        }
        if (text.length < 600 && BLOCKED_CONTENT_RE.test(text)) {
            return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: 'blocked' };
        }
        const titleMatch = /^Title:\s*(.+)$/m.exec(text);
        const title = titleMatch ? titleMatch[1].trim() : rawUrl;
        return { ok: true, title, url: rawUrl, kind: '网页(渲染)', meta: '', content: text };
    }
    catch (error) {
        return {
            ok: false,
            title: '',
            url: rawUrl,
            kind: '网页',
            meta: '',
            content: '',
            reason: controller.signal.aborted ? 'jina-timeout' : `jina-error:${String(error?.message || error)}`,
        };
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}
async function readWebpageMulti(rawUrl, options = {}) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    }
    catch {
        return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: 'invalid-url' };
    }
    if (!/^https?:$/i.test(parsed.protocol) || isPrivateHost(parsed.hostname)) {
        return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: 'blocked-private-host' };
    }
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
        return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: 'no-fetch' };
    }
    // 单步严格短超时（最多 3.5 秒），确保即使失败也留足时间给模型在下一轮用 web_search 自救
    const stepTimeout = Math.max(1500, Math.min(3500, Number(options.timeoutMs ?? 3500)));
    const maxChars = Math.max(800, Number(options.maxChars ?? 3600));
    const tried = [];
    const reasons = [];
    // 1) 已有轻量基础适配器（GitHub / npm）
    if ((0, pageread_1.parseGitHubUrl)(parsed.toString()) || (0, pageread_1.parseNpmUrl)(parsed.toString())) {
        tried.push('api-adapter');
        const doc = await (0, pageread_1.readPage)(parsed.toString(), {
            apiKey: options.apiKey || '',
            baseUrl: options.baseUrl || '',
            githubToken: options.githubToken,
            timeoutMs: stepTimeout,
            maxChars,
            fetchImpl,
        });
        if (doc.ok)
            return { ...doc, tried };
        if (doc.reason)
            reasons.push(doc.reason);
    }
    // 2) 智能直连优先（快、零第三方依赖，支持浏览器头 + Cookie 握手 + OG/JSON-LD/正文融合）
    tried.push('smart-direct');
    const direct = await trySmartDirectFetch(parsed, stepTimeout, fetchImpl, options.signal);
    if (direct.ok)
        return { ...direct, tried };
    if (direct.reason)
        reasons.push(direct.reason);
    // 3) 若当前 API 环境支持服务端 Fetch（如 DeepSeek），作为第二顺位尝试
    if (options.apiKey && /deepseek/i.test(String(options.baseUrl || ''))) {
        tried.push('provider-fetch');
        const ds = await (0, pageread_1.readPage)(parsed.toString(), {
            apiKey: options.apiKey,
            baseUrl: options.baseUrl || '',
            githubToken: options.githubToken,
            timeoutMs: stepTimeout,
            maxChars,
            fetchImpl,
        });
        if (ds.ok)
            return { ...ds, tried };
        if (ds.reason)
            reasons.push(ds.reason);
    }
    // 4) Jina 无头渲染兜底（严格短超时 3s，解决需要执行 JS 的 SPA，绝不拖死整轮预算）
    tried.push('jina');
    const jina = await tryJinaReader(parsed.toString(), Math.min(3000, stepTimeout), fetchImpl, options.signal);
    if (jina.ok)
        return { ...jina, tried };
    if (jina.reason)
        reasons.push(jina.reason);
    const blocked = reasons.some((r) => /blocked|401|403|412|429/i.test(String(r)));
    return {
        ok: false,
        title: '',
        url: parsed.toString(),
        kind: '网页',
        meta: '',
        content: '',
        reason: reasons.join(', ') || 'fetch-failed',
        blocked,
        tried,
        suggestedQueries: buildSuggestedQueries(parsed),
    };
}
function createReadWebpageTool(options) {
    return {
        name: 'read_webpage',
        description: '打开并读取指定网页的正文与元数据（支持静态页、SPA 首屏数据与渲染降级）。遇到长网页时可传 focus 指定关注点。若目标站因防爬虫/登录墙返回 blocked，请立即改用 web_search 搜索 suggested_queries 或站外讨论。',
        parameters: {
            type: 'object',
            properties: {
                url: {
                    type: 'string',
                    description: '要读取的完整 http(s) 网页链接',
                },
                focus: {
                    type: 'string',
                    description: '可选：希望重点查看的内容关键词（用于从长网页中筛选最相关段落）',
                },
            },
            required: ['url'],
        },
        timeoutMs: Math.max(4000, Math.min(8000, Number(options.timeoutMs ?? 6000))),
        async execute(args, ctx) {
            const url = String(args?.url || '').trim();
            const focus = String(args?.focus || '').trim();
            if (!url)
                return JSON.stringify({ ok: false, error: 'url 不能为空' });
            const maxChars = Math.max(800, Number(options.maxChars ?? 3600));
            const cacheKey = `rp|${url}`;
            let doc = null;
            const cached = options.getCache?.(cacheKey);
            if (cached) {
                try {
                    doc = JSON.parse(cached);
                }
                catch {
                    doc = null;
                }
            }
            if (!doc) {
                doc = await readWebpageMulti(url, { ...options, maxChars, signal: ctx.signal });
                if (doc.ok)
                    options.setCache?.(cacheKey, JSON.stringify(doc));
            }
            if (!doc.ok) {
                return JSON.stringify({
                    ok: false,
                    url,
                    blocked: Boolean(doc.blocked),
                    reason: doc.reason || 'failed',
                    suggested_queries: doc.suggestedQueries || [],
                    hint: doc.blocked
                        ? '目标站点开启防爬虫或需要登录，无法直接打开。请立即用 web_search 搜索 suggested_queries 中的关键词或该页面的站外讨论；如果依然查不到，如实说明打不开，禁止编造。'
                        : '网页读取失败，请尝试用 web_search 补充查询，查不到就直说打不开。',
                });
            }
            const body = selectRelevantChunks(doc.content, focus, maxChars);
            return [
                `标题：${doc.title || doc.url}`,
                `类型：${doc.kind}${doc.meta ? ` | ${doc.meta}` : ''}`,
                `URL：${doc.url}`,
                `正文：\n${body}`,
            ].join('\n');
        },
    };
}

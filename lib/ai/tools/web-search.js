"use strict";
/**
 * 零 Key 多源联网搜索工具（web_search）。
 *
 * 降级顺序：
 * 1. DeepSeek Search（仅在 aiBaseUrl 为 deepseek 且有 apiKey 时优先尝试，复用现有 Key）
 * 2. Bing 轻量网页检索（cn.bing.com，国内服务器直连快、零 Key、中英文稳定）
 * 3. DuckDuckGo Lite（零 Key，海外兜底）
 *
 * 纯 TypeScript，零 Koishi 依赖。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.decodeBingUrl = decodeBingUrl;
exports.parseBingHtml = parseBingHtml;
exports.parseDuckDuckGoLiteHtml = parseDuckDuckGoLiteHtml;
exports.runMultiWebSearch = runMultiWebSearch;
exports.createWebSearchTool = createWebSearchTool;
const websearch_1 = require("../websearch");
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
function decodeHtmlEntities(raw) {
    return String(raw || '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n) || 32))
        .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16) || 32));
}
function stripTags(html) {
    return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
}
/** 解码 Bing 重定向链接里的 `u=a1<base64url>`，拿到真实目标 URL。 */
function decodeBingUrl(rawUrl) {
    const url = decodeHtmlEntities(String(rawUrl || '').trim());
    if (!url)
        return '';
    try {
        const parsed = new URL(url, 'https://cn.bing.com');
        if (/(^|\.)bing\.com$/i.test(parsed.hostname) && parsed.pathname.startsWith('/ck/a')) {
            const u = parsed.searchParams.get('u') || '';
            if (u.startsWith('a1')) {
                const b64 = u.slice(2).replace(/-/g, '+').replace(/_/g, '/');
                const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
                const decoded = Buffer.from(padded, 'base64').toString('utf8');
                if (/^https?:\/\//i.test(decoded))
                    return decoded;
            }
        }
        return /^https?:\/\//i.test(parsed.toString()) ? parsed.toString() : '';
    }
    catch {
        return /^https?:\/\//i.test(url) ? url : '';
    }
}
function parseBingHtml(html, maxResults = 5) {
    const results = [];
    const seen = new Set();
    const blocks = String(html || '').match(/<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>[\s\S]*?<\/li>/gi) || [];
    for (const block of blocks) {
        const linkMatch = /<h2[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
        if (!linkMatch)
            continue;
        const url = decodeBingUrl(linkMatch[1]);
        const title = stripTags(linkMatch[2]);
        if (!url || !title || seen.has(url))
            continue;
        const captionMatch = /<div\b[^>]*class="[^"]*\bb_caption\b[^"]*"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
            || /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block);
        const summary = captionMatch ? stripTags(captionMatch[1]) : '';
        let siteName = '';
        try {
            siteName = new URL(url).hostname.replace(/^www\./, '');
        }
        catch { /* ignore */ }
        seen.add(url);
        results.push({ title, url, summary, siteName, date: '' });
        if (results.length >= maxResults)
            break;
    }
    return results;
}
function parseDuckDuckGoLiteHtml(html, maxResults = 5) {
    const results = [];
    const seen = new Set();
    const linkRe = /<a\b[^>]*class=['"][^'"]*result-link[^'"]*['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRe = /<td\b[^>]*class=['"][^'"]*result-snippet[^'"]*['"][^>]*>([\s\S]*?)<\/td>/gi;
    const links = [];
    let m;
    while ((m = linkRe.exec(html)) !== null) {
        let url = decodeHtmlEntities(m[1]);
        try {
            const parsed = new URL(url, 'https://duckduckgo.com');
            const uddg = parsed.searchParams.get('uddg');
            if (uddg && /^https?:\/\//i.test(uddg))
                url = uddg;
        }
        catch { /* ignore */ }
        const title = stripTags(m[2]);
        if (/^https?:\/\//i.test(url) && title)
            links.push({ url, title });
    }
    const snippets = [];
    while ((m = snippetRe.exec(html)) !== null) {
        snippets.push(stripTags(m[1]));
    }
    for (let i = 0; i < links.length && results.length < maxResults; i += 1) {
        const item = links[i];
        if (seen.has(item.url))
            continue;
        seen.add(item.url);
        let siteName = '';
        try {
            siteName = new URL(item.url).hostname.replace(/^www\./, '');
        }
        catch { /* ignore */ }
        results.push({
            title: item.title,
            url: item.url,
            summary: snippets[i] || '',
            siteName,
            date: '',
        });
    }
    return results;
}
async function searchBing(query, maxResults, timeoutMs, fetchImpl, signal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&count=${maxResults}&setlang=zh-Hans`;
        const res = await fetchImpl(url, {
            headers: {
                'User-Agent': BROWSER_UA,
                'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                Accept: 'text/html,application/xhtml+xml',
            },
            signal: controller.signal,
        });
        if (!res.ok)
            return { ok: false, results: [], reason: `bing-http-${res.status}` };
        const html = await res.text();
        const results = parseBingHtml(html, maxResults);
        if (!results.length)
            return { ok: false, results: [], reason: 'bing-empty' };
        return { ok: true, results };
    }
    catch (error) {
        return {
            ok: false,
            results: [],
            reason: controller.signal.aborted ? 'bing-timeout' : `bing-error:${String(error?.message || error)}`,
        };
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}
async function searchDuckDuckGo(query, maxResults, timeoutMs, fetchImpl, signal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;
        const res = await fetchImpl(url, {
            headers: {
                'User-Agent': BROWSER_UA,
                'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            },
            signal: controller.signal,
        });
        if (!res.ok)
            return { ok: false, results: [], reason: `ddg-http-${res.status}` };
        const html = await res.text();
        const results = parseDuckDuckGoLiteHtml(html, maxResults);
        if (!results.length)
            return { ok: false, results: [], reason: 'ddg-empty' };
        return { ok: true, results };
    }
    catch (error) {
        return {
            ok: false,
            results: [],
            reason: controller.signal.aborted ? 'ddg-timeout' : `ddg-error:${String(error?.message || error)}`,
        };
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}
async function runMultiWebSearch(query, options = {}) {
    const cleanQuery = String(query || '').trim().slice(0, 160);
    if (!cleanQuery)
        return { ok: false, source: 'none', results: [], errors: ['empty-query'] };
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function')
        return { ok: false, source: 'none', results: [], errors: ['no-fetch'] };
    const maxResults = Math.max(1, Math.min(8, Number(options.maxResults ?? 5)));
    const timeoutMs = Math.max(1500, Math.min(10000, Number(options.timeoutMs ?? 4500)));
    const errors = [];
    // 1) DeepSeek Search（仅在 baseUrl 指向 DeepSeek 且配有 apiKey 时尝试）
    const baseUrl = String(options.baseUrl || '');
    if (options.apiKey && /deepseek/i.test(baseUrl)) {
        const ds = await (0, websearch_1.fetchWebSearch)({
            query: cleanQuery,
            apiKey: options.apiKey,
            baseUrl,
            maxResults,
            timeoutMs,
            maxChars: 2400,
        }, fetchImpl);
        if (ds.ok && ds.results?.length) {
            return { ok: true, source: 'deepseek', results: ds.results.slice(0, maxResults), errors };
        }
        errors.push(`deepseek:${ds.reason || 'failed'}`);
    }
    // 2) Bing 轻量检索（零 Key，国内直连稳定）
    const bing = await searchBing(cleanQuery, maxResults, timeoutMs, fetchImpl, options.signal);
    if (bing.ok && bing.results.length) {
        return { ok: true, source: 'bing', results: bing.results, errors };
    }
    if (bing.reason)
        errors.push(bing.reason);
    // 3) DuckDuckGo Lite（零 Key 兜底）
    const ddg = await searchDuckDuckGo(cleanQuery, maxResults, timeoutMs, fetchImpl, options.signal);
    if (ddg.ok && ddg.results.length) {
        return { ok: true, source: 'ddg', results: ddg.results, errors };
    }
    if (ddg.reason)
        errors.push(ddg.reason);
    return { ok: false, source: 'none', results: [], errors };
}
function createWebSearchTool(options) {
    return {
        name: 'web_search',
        description: '联网搜索最新信息、事实、新闻、百科或某个打不开页面的站外讨论。参数 query 应为精炼的搜索关键词（不要带口语），可根据上轮结果改词重试。',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: '精炼的搜索关键词（建议 2~40 字，不要带“帮我搜一下”等口语）',
                },
                count: {
                    type: 'integer',
                    description: '返回条数，1~8，默认 5',
                },
            },
            required: ['query'],
        },
        timeoutMs: Math.max(4000, Number(options.timeoutMs ?? 5000) * 2),
        async execute(args, ctx) {
            const query = String(args?.query || '').trim().slice(0, 160);
            if (!query)
                return JSON.stringify({ ok: false, error: 'query 不能为空' });
            const count = Math.max(1, Math.min(8, Number(args?.count ?? options.maxResults ?? 5)));
            const cacheKey = `ws|${count}|${query}`;
            const cached = options.getCache?.(cacheKey);
            if (cached)
                return cached;
            if (ctx.groupId && options.checkQuota) {
                const denied = options.checkQuota(ctx.groupId);
                if (denied)
                    return JSON.stringify({ ok: false, error: denied });
            }
            const outcome = await runMultiWebSearch(query, {
                ...options,
                maxResults: count,
                signal: ctx.signal,
            });
            if (!outcome.ok || !outcome.results.length) {
                return JSON.stringify({
                    ok: false,
                    query,
                    error: `未找到结果（${outcome.errors.join(', ') || 'no-results'}），建议换更简短或不同的关键词重试。`,
                });
            }
            const text = [
                `搜索源：${outcome.source}，关键词：${query}`,
                ...outcome.results.map((item, idx) => {
                    const meta = [item.siteName, item.date ? item.date.slice(0, 10) : ''].filter(Boolean).join('，');
                    const sum = String(item.summary || '').replace(/\s+/g, ' ').slice(0, 260);
                    return `[${idx + 1}] ${item.title}${meta ? `（${meta}）` : ''}\nURL: ${item.url}\n摘要: ${sum || '（无摘要）'}`;
                }),
            ].join('\n\n');
            options.setCache?.(cacheKey, text);
            return text;
        },
    };
}

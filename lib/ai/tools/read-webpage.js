"use strict";
/**
 * 多级抗反爬网页读取工具（read_webpage）。
 *
 * 读取优先级（零额外 Key，跨模型通用）：
 * 1. 站点公开 API 适配器：GitHub（仓库/Issue/PR）、npm、B站（video/b23.tv）、Wikipedia / 萌娘百科
 * 2. Jina Reader（https://r.jina.ai/{url}，内置无头渲染过 SPA / JS 与基础反爬，转 Markdown）
 * 3. DeepSeek Fetch（仅在 DeepSeek 环境下尝试）
 * 4. 直连 HTML 抓取 + 正文清洗兜底（带反爬/登录墙检测）
 *
 * 支持 `focus` 参数按段落相关性打分截取最相关片段；
 * 若遇到强反爬/登录墙，明确返回 `blocked` 并引导模型改用 `web_search` 搜站外讨论。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.selectRelevantChunks = selectRelevantChunks;
exports.readWebpageMulti = readWebpageMulti;
exports.createReadWebpageTool = createReadWebpageTool;
const pageread_1 = require("../pageread");
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const BLOCKED_CONTENT_RE = /(just a moment\.\.\.|enable javascript and cookies|cf-browser-verification|captcha|验证码|人机验证|安全验证|请先登录|登录后查看|访问受限|access denied|403 forbidden|robot check)/i;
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
        let score = index === 0 ? 1.5 : 0; // 首段通常有核心概述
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
/** B站视频适配器（支持 bilibili.com/video/BV...、av... 以及 b23.tv 短链）。 */
async function tryBilibiliAdapter(url, timeoutMs, fetchImpl, signal) {
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const isB23 = host === 'b23.tv';
    const isBili = host === 'bilibili.com' || host === 'm.bilibili.com';
    if (!isB23 && !isBili)
        return null;
    let targetUrl = url.toString();
    if (isB23) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetchImpl(targetUrl, {
                method: 'GET',
                redirect: 'follow',
                headers: { 'User-Agent': BROWSER_UA },
                signal: controller.signal,
            });
            if (res.url)
                targetUrl = res.url;
        }
        catch {
            return null;
        }
        finally {
            clearTimeout(timer);
        }
    }
    const bvMatch = /\/video\/(BV[0-9A-Za-z]+)/i.exec(targetUrl);
    const avMatch = /\/video\/av(\d+)/i.exec(targetUrl);
    if (!bvMatch && !avMatch)
        return null;
    const query = bvMatch ? `bvid=${encodeURIComponent(bvMatch[1])}` : `aid=${encodeURIComponent(avMatch[1])}`;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetchImpl(`https://api.bilibili.com/x/web-interface/view?${query}`, {
            headers: { 'User-Agent': BROWSER_UA, Referer: 'https://www.bilibili.com/' },
            signal: controller.signal,
        });
        if (!res.ok)
            return null;
        const json = await res.json();
        const d = json?.data;
        if (!d || json?.code !== 0)
            return null;
        const pubDate = d.pubdate ? new Date(d.pubdate * 1000).toISOString().slice(0, 10) : '';
        const pages = Array.isArray(d.pages) && d.pages.length > 1
            ? `分P（共 ${d.pages.length}P）：${d.pages.slice(0, 8).map((p) => p.part).filter(Boolean).join(' / ')}`
            : '';
        const stat = d.stat || {};
        const content = [
            `标题：${d.title || ''}`,
            `UP主：${d.owner?.name || '未知'}`,
            `分区：${d.tname || '未知'}${pubDate ? ` | 发布：${pubDate}` : ''}`,
            `数据：播放 ${stat.view ?? 0}，点赞 ${stat.like ?? 0}，投币 ${stat.coin ?? 0}，收藏 ${stat.favorite ?? 0}，评论 ${stat.reply ?? 0}`,
            pages,
            `\n简介：\n${String(d.desc || '（无简介）').trim()}`,
        ].filter(Boolean).join('\n');
        return {
            ok: true,
            title: String(d.title || targetUrl),
            url: `https://www.bilibili.com/video/${d.bvid || (bvMatch ? bvMatch[1] : `av${avMatch[1]}`)}`,
            kind: 'B站视频',
            meta: `UP主：${d.owner?.name || '未知'}`,
            content,
        };
    }
    catch {
        return null;
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}
/** Wikipedia / 萌娘百科 MediaWiki API 适配器。 */
async function tryWikiAdapter(url, timeoutMs, fetchImpl, signal) {
    const host = url.hostname.toLowerCase();
    const isWiki = /\.wikipedia\.org$/i.test(host) || host === 'zh.moegirl.org.cn';
    if (!isWiki)
        return null;
    const m = /^\/wiki\/([^#?]+)/.exec(url.pathname);
    if (!m)
        return null;
    const title = decodeURIComponent(m[1]).replace(/_/g, ' ');
    const apiUrl = `https://${host}/w/api.php?action=query&prop=extracts&explaintext=1&exchars=4000&redirects=1&format=json&titles=${encodeURIComponent(title)}`;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetchImpl(apiUrl, {
            headers: { 'User-Agent': 'qqgm-reader/1.8' },
            signal: controller.signal,
        });
        if (!res.ok)
            return null;
        const json = await res.json();
        const pages = json?.query?.pages || {};
        const first = Object.values(pages)[0];
        if (!first || first.missing || !first.extract)
            return null;
        return {
            ok: true,
            title: String(first.title || title),
            url: url.toString(),
            kind: host.includes('moegirl') ? '萌娘百科' : '维基百科',
            meta: '',
            content: String(first.extract),
        };
    }
    catch {
        return null;
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}
/** Jina Reader：零 Key 无头渲染 + Markdown 提取，可过 SPA 和多数基础反爬。 */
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
        return { ok: true, title, url: rawUrl, kind: '网页(Jina渲染)', meta: '', content: text };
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
/** 轻量直连 HTML 提取兜底（静态页面零依赖、低延迟，同时检测反爬）。 */
async function tryDirectHtml(rawUrl, timeoutMs, fetchImpl, signal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetchImpl(rawUrl, {
            headers: {
                'User-Agent': BROWSER_UA,
                Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
                'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            },
            signal: controller.signal,
        });
        if (res.status === 401 || res.status === 403 || res.status === 429) {
            return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: `blocked-http-${res.status}` };
        }
        if (!res.ok) {
            return { ok: false, title: '', url: rawUrl, kind: '网页', meta: '', content: '', reason: `direct-http-${res.status}` };
        }
        const html = await res.text();
        const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
        const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : rawUrl;
        const stripped = (0, pageread_1.cleanPageContent)(html
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
            .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
            .replace(/<(nav|footer|header|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
            .replace(/<\/(p|div|li|h[1-6]|tr|br|article|section)>/gi, '\n')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"'));
        if (!stripped || stripped.length < 40) {
            return { ok: false, title, url: rawUrl, kind: '网页', meta: '', content: '', reason: 'direct-empty-spa' };
        }
        if (stripped.length < 600 && BLOCKED_CONTENT_RE.test(stripped)) {
            return { ok: false, title, url: rawUrl, kind: '网页', meta: '', content: '', reason: 'blocked' };
        }
        return { ok: true, title, url: rawUrl, kind: '网页(直连)', meta: '', content: stripped };
    }
    catch (error) {
        return {
            ok: false,
            title: '',
            url: rawUrl,
            kind: '网页',
            meta: '',
            content: '',
            reason: controller.signal.aborted ? 'direct-timeout' : `direct-error:${String(error?.message || error)}`,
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
    const timeoutMs = Math.max(2000, Math.min(10000, Number(options.timeoutMs ?? 6000)));
    const maxChars = Math.max(800, Number(options.maxChars ?? 3600));
    const tried = [];
    // 1) 站点公开 API 适配器：GitHub / npm / B站 / Wiki
    if ((0, pageread_1.parseGitHubUrl)(parsed.toString()) || (0, pageread_1.parseNpmUrl)(parsed.toString())) {
        tried.push('api-adapter');
        const doc = await (0, pageread_1.readPage)(parsed.toString(), {
            apiKey: options.apiKey || '',
            baseUrl: options.baseUrl || '',
            githubToken: options.githubToken,
            timeoutMs,
            maxChars,
            fetchImpl,
        });
        if (doc.ok)
            return { ...doc, tried };
    }
    const bili = await tryBilibiliAdapter(parsed, timeoutMs, fetchImpl, options.signal);
    if (bili?.ok)
        return { ...bili, tried: [...tried, 'bilibili-api'] };
    const wiki = await tryWikiAdapter(parsed, timeoutMs, fetchImpl, options.signal);
    if (wiki?.ok)
        return { ...wiki, tried: [...tried, 'wiki-api'] };
    // 2) Jina Reader（内置无头渲染，专治 SPA / 动态网页与基础反爬）
    tried.push('jina');
    const jina = await tryJinaReader(parsed.toString(), timeoutMs, fetchImpl, options.signal);
    if (jina.ok)
        return { ...jina, tried };
    // 3) DeepSeek Fetch（仅当配置了 DeepSeek 时备选）
    if (options.apiKey && /deepseek/i.test(String(options.baseUrl || ''))) {
        tried.push('deepseek-fetch');
        const ds = await (0, pageread_1.readPage)(parsed.toString(), {
            apiKey: options.apiKey,
            baseUrl: options.baseUrl || '',
            githubToken: options.githubToken,
            timeoutMs,
            maxChars,
            fetchImpl,
        });
        if (ds.ok)
            return { ...ds, tried };
    }
    // 4) 直连 HTML 兜底
    tried.push('direct-html');
    const direct = await tryDirectHtml(parsed.toString(), Math.min(timeoutMs, 4500), fetchImpl, options.signal);
    if (direct.ok)
        return { ...direct, tried };
    const reasons = [jina.reason, direct.reason].filter(Boolean);
    const blocked = reasons.some((r) => /blocked|401|403|429/i.test(String(r)));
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
    };
}
function createReadWebpageTool(options) {
    return {
        name: 'read_webpage',
        description: '打开并读取指定网页的正文内容（支持动态渲染页面、GitHub、npm、B站、维基百科等）。遇到长网页时可传 focus 指定关注点。若目标站因防爬虫/登录墙返回 blocked，请改用 web_search 搜索该链接的标题或站外讨论。',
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
        timeoutMs: Math.max(5000, Number(options.timeoutMs ?? 6000) * 2),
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
                    hint: doc.blocked
                        ? '目标站点开启防爬虫或需要登录，无法直接打开。请尝试用 web_search 搜索该链接的标题、关键词或站外讨论；如果依然查不到，如实说明打不开，禁止编造。'
                        : '网页读取失败，可尝试用 web_search 补充查询，查不到就直说打不开。',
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

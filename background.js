// background.js - Chrome Extension Service Worker
// 注意：本文件是 SW realm 里唯一的 classic script，顶层声明不会与其它文件冲突。
// 新增共享模块一律放 shared/，用 (function(global){…})(globalThis) 命名空间 IIFE 暴露。
importScripts(
    'shared/protocol.js',
    'shared/keys.js',
    'shared/base64.js',
    'shared/url.js',
    'shared/m3u8.js',
    'shared/media-key.js'
);

const DEBUG = false;
const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

const MSG = FreeDlMsg;
const KEYS = FreeDlKeys;
const { bytesToBase64 } = FreeDlBase64;
const { resolveUrl, normalizeOrigin } = FreeDlUrl;
const { idToken, mediaKeyFor } = FreeDlMedia;
const { isMasterPlaylist, parseM3U8, parseKeyLine, ivFromSequence, resolveMasterPlaylist } = FreeDlM3u8;

// ========== Offscreen Document ==========
let offscreenDocument = null;

async function getOrCreateOffscreenDocument() {
    if (offscreenDocument) return offscreenDocument;

    const existing = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL('offscreen.html')]
    });

    if (existing.length > 0) {
        offscreenDocument = existing[0];
        return offscreenDocument;
    }

    const created = await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS'],
        justification: 'Download large files with stream processing to avoid memory limitations'
    });
    offscreenDocument = created;
    return offscreenDocument;
}

async function closeOffscreenDocument() {
    if (offscreenDocument) {
        try {
            await chrome.offscreen.closeDocument();
            offscreenDocument = null;
            log('Offscreen document closed');
        } catch (e) {
            warn('Error closing offscreen document:', e);
        }
    }
}

// ========== URL Detection & Storage ==========
// tabId → Map<url, { origin, title, lastSeen }>
// 来源按「每个 URL」记录：跨站保留后，每个视频要能标出它来自哪个站
const detectedUrls = new Map();
const tabTopOrigin = new Map();   // tabId → 顶层页面 origin
const closedTabs = new Set();     // 已关闭标签页：条目仍保留

const MAX_URLS_PER_TAB = 50;
const MAX_URLS_TOTAL = 500;
const HOT_WINDOW_MS = 60 * 1000;

// ========== Media Activity ==========
// 「正在播放」的信号：同一个视频 ID 的分片还在被持续请求。
// 播放列表只在开始时请求一次，分片则一直在请求，所以活动时间能区分「正在看的」和「预加载过的」。
const ACTIVITY_TTL_MS = 30 * 60 * 1000;
const ACTIVITY_MAX_PER_TAB = 200;
const mediaActivity = new Map(); // tabId → Map<token, lastSeenMs>

function touchMediaActivity(tabId, url) {
    if (!tabId || tabId <= 0) return;
    const token = idToken(url);
    if (!token) return;

    let perTab = mediaActivity.get(tabId);
    if (!perTab) {
        perTab = new Map();
        mediaActivity.set(tabId, perTab);
    }
    perTab.set(token, Date.now());

    if (perTab.size > ACTIVITY_MAX_PER_TAB) {
        const oldest = [...perTab.entries()].sort((a, b) => a[1] - b[1]);
        const drop = perTab.size - ACTIVITY_MAX_PER_TAB;
        for (let i = 0; i < drop; i++) perTab.delete(oldest[i][0]);
    }
}

function activityOf(tabId) {
    const perTab = mediaActivity.get(tabId);
    if (!perTab) return {};
    const now = Date.now();
    const out = {};
    for (const [token, ts] of perTab) {
        if (now - ts > ACTIVITY_TTL_MS) perTab.delete(token);
        else out[token] = ts;
    }
    return out;
}

// ========== 检测结果的持久化与淘汰 ==========

let detectReady = Promise.resolve();
let flushTimer = null;
let flushChain = Promise.resolve();

async function flushDetection() {
    await detectReady;
    const tabs = {};
    for (const [tabId, perTab] of detectedUrls) {
        const entries = {};
        for (const [url, entry] of perTab) {
            entries[url] = {
                origin: entry.origin || '',
                title: entry.title || '',
                docUrl: entry.docUrl || '',
                lastSeen: entry.lastSeen || 0
            };
        }
        tabs[tabId] = { closed: closedTabs.has(Number(tabId)), entries };
    }

    try {
        await chrome.storage.session.set({ [KEYS.VIDEOS]: { tabs } });
    } catch (e) {
        warn('persist detection failed:', e);
    }
}

// 内存是唯一真源，写全量快照；尾防抖避免直播清单每个分片都写盘
function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
        flushTimer = null;
        flushChain = flushChain.then(flushDetection).catch(() => {});
    }, 250);
}

function isHotIn(tabId, url) {
    const token = idToken(url);
    if (!token) return false;
    const ts = mediaActivity.get(tabId)?.get(token);
    return !!ts && Date.now() - ts < HOT_WINDOW_MS;
}

// 按 mediaKey 整组淘汰，避免把 master/变体/音轨拆散后留下孤儿音轨
function evictFromTab(tabId, perTab, need) {
    const candidates = [...perTab.entries()]
        .filter(([url]) => !isHotIn(tabId, url))
        .sort((a, b) => (a[1].lastSeen || 0) - (b[1].lastSeen || 0));

    let removed = 0;
    for (const [url] of candidates) {
        if (removed >= need) break;
        const key = mediaKeyFor(url);
        for (const candidate of [...perTab.keys()]) {
            if (mediaKeyFor(candidate) === key && perTab.delete(candidate)) removed++;
        }
    }
}

function pruneDetection() {
    for (const [tabId, perTab] of detectedUrls) {
        if (perTab.size > MAX_URLS_PER_TAB) {
            evictFromTab(tabId, perTab, perTab.size - MAX_URLS_PER_TAB);
        }
    }

    let total = 0;
    for (const perTab of detectedUrls.values()) total += perTab.size;
    if (total <= MAX_URLS_TOTAL) return;

    const all = [];
    for (const [tabId, perTab] of detectedUrls) {
        for (const [url, entry] of perTab) {
            if (!isHotIn(tabId, url)) {
                all.push({ tabId, key: mediaKeyFor(url), at: entry.lastSeen || 0 });
            }
        }
    }
    all.sort((a, b) => a.at - b.at);

    for (const item of all) {
        if (total <= MAX_URLS_TOTAL) break;
        const perTab = detectedUrls.get(item.tabId);
        if (!perTab) continue;
        for (const url of [...perTab.keys()]) {
            if (mediaKeyFor(url) === item.key && perTab.delete(url)) total--;
        }
    }
}

// 该 (tab, origin) 首次出现时抓一次标题快照：跨站/关标签页后标题不会退化成当前页标题
// 标题按「文档」抓：同站跳转/重载后 documentId 变了，才能拿到新页面的标题。
// 抓到的标题要缓存下来：同一文档里后来才捕获的视频（滚动加载、清单 token 轮换）直接复用，
// 否则这些条目永远没有标题，列表只能退化显示域名。
const titleByKey = new Map();      // key → title
const pendingTitles = new Set();   // 正在抓的 key，避免并发重复请求
const TITLE_CACHE_MAX = 200;

function applyTitle(tabId, origin, documentId, docUrl, title) {
    const perTab = detectedUrls.get(tabId);
    if (!perTab) return;

    let changed = false;
    for (const entry of perTab.values()) {
        if (entry.title) continue;
        // SPA（如 X）documentId 不变但路由会变，所以优先按「文档 + 路由」匹配，
        // 否则整站会共用第一次抓到的那条标题
        if (docUrl ? entry.docUrl === docUrl
            : documentId ? entry.documentId === documentId
                : entry.origin === origin) {
            entry.title = title;
            changed = true;
        }
    }
    if (changed) scheduleFlush();
}

function ensureTitle(tabId, origin, documentId, docUrl) {
    if (!documentId && !docUrl && !origin) return;

    const key = docUrl
        ? `${tabId}|${docUrl}`
        : `${tabId}|${documentId || `origin:${origin}`}`;

    if (titleByKey.has(key)) {
        applyTitle(tabId, origin, documentId, docUrl, titleByKey.get(key));
        return;
    }
    if (pendingTitles.has(key)) return;
    pendingTitles.add(key);

    chrome.tabs.get(tabId).then(tab => {
        const title = String(tab?.title || '').trim().slice(0, 120);
        if (!title) return;

        titleByKey.set(key, title);
        if (titleByKey.size > TITLE_CACHE_MAX) {
            titleByKey.delete(titleByKey.keys().next().value);
        }
        applyTitle(tabId, origin, documentId, docUrl, title);
    }).catch(() => {}).finally(() => pendingTitles.delete(key));
}

function addUrl(tabId, url, pageUrl = '', documentId = '', docUrl = '') {
    if (tabId <= 0 || !url) return;

    const isFirstForTab = !detectedUrls.has(tabId);
    let perTab = detectedUrls.get(tabId);
    if (!perTab) {
        perTab = new Map();
        detectedUrls.set(tabId, perTab);
    }

    const origin = tabTopOrigin.get(tabId) || normalizeOrigin(pageUrl);
    const existing = perTab.get(url);
    perTab.set(url, {
        origin: (existing && existing.origin) || origin || '',
        title: (existing && existing.title) || '',
        documentId: (existing && existing.documentId) || documentId || '',
        docUrl: (existing && existing.docUrl) || docUrl || '',
        lastSeen: Date.now()
    });

    closedTabs.delete(tabId);
    if (origin || documentId || docUrl) ensureTitle(tabId, origin, documentId, docUrl);

    pruneDetection();
    scheduleFlush();

    // 首次检测到 m3u8 时点亮扩展图标
    if (isFirstForTab) {
        chrome.action.setIcon({
            tabId,
            path: { 16: 'icons/icon-16-up.png' }
        }).catch(() => {});
    }
}

function mergeTab(tabId, incoming) {
    let perTab = detectedUrls.get(tabId);
    if (!perTab) {
        perTab = new Map();
        detectedUrls.set(tabId, perTab);
    }
    for (const [url, entry] of incoming) {
        if (!perTab.has(url)) perTab.set(url, entry);
    }
}

async function restoreUrls() {
    try {
        const data = await chrome.storage.session.get(KEYS.VIDEOS);
        const saved = /** @type {any} */ (data[KEYS.VIDEOS]);
        if (!saved || !saved.tabs) return;

        for (const [tid, tab] of Object.entries(saved.tabs)) {
            const tabId = Number(tid);
            const perTab = new Map();
            for (const [url, entry] of Object.entries((tab && tab.entries) || {})) {
                perTab.set(url, {
                    origin: (entry && entry.origin) || '',
                    title: (entry && entry.title) || '',
                    docUrl: (entry && entry.docUrl) || '',
                    lastSeen: (entry && entry.lastSeen) || 0
                });
            }
            if (perTab.size > 0) mergeTab(tabId, perTab);
            if (tab && tab.closed) closedTabs.add(tabId);
        }
    } catch (e) {
        warn('restoreUrls failed:', e);
    }
}

// SW 刚醒时还没看到 main_frame，先用现有标签页的 URL 播种顶层 origin
async function seedTabOrigins() {
    try {
        const tabs = await chrome.tabs.query({});
        for (const tab of tabs) {
            const origin = normalizeOrigin(tab.url || '');
            if (tab.id && origin) tabTopOrigin.set(tab.id, origin);
        }
    } catch {}
}

// 分片 / 密钥 / 图片 / 字幕不是播放列表：Yahoo 这类站点的分片路径里就带 /hls/
const MEDIA_PART_RE = /\.(ts|m4s|mp4|m4a|aac|key|vtt|webvtt|jpg|jpeg|png|webp|gif)$/i;

function isM3u8Url(url) {
    if (!url || typeof url !== 'string') return false;

    // 只看 pathname：play.m3u8?src=video.mp4 这种不能被 query 里的后缀误杀
    let pathname = url;
    try {
        pathname = new URL(url).pathname;
    } catch {}
    if (MEDIA_PART_RE.test(pathname)) return false;

    return /\.(m3u8|m3u|hls)([?#]|$)/i.test(url) ||
           // 参数形式 / 无扩展名：.../video?format=m3u8
           /[?&=_-]m3u8(?:[?&#=_-]|$)/i.test(url);
}

function setupWebRequestListener() {
    /** @type {any} */ (chrome.webRequest.onBeforeRequest).addListener(
        (details) => {
            if (details.type === 'main_frame' && details.tabId > 0) {
                // 导航不再清空检测结果（跨站也要保留），只更新来源与「谁在播」
                const origin = normalizeOrigin(details.url);
                if (origin) tabTopOrigin.set(details.tabId, origin);
                mediaActivity.delete(details.tabId);
                closedTabs.delete(details.tabId);
            }
            // 任何请求都记一次活动时间：分片请求持续不断，能反映「哪个视频正在播放」
            touchMediaActivity(details.tabId, details.url);

            const captured = isM3u8Url(details.url);
            noteRecentMedia(details.tabId, details.url, captured);
            if (captured && details.tabId > 0) {
                addUrl(details.tabId, details.url, details.initiator || '',
                    details.documentId || '', /** @type {any} */ (details).documentUrl || '');
            }
        },
        { urls: ['<all_urls>'] },
        []
    );

    chrome.webRequest.onBeforeRedirect.addListener(
        (details) => {
            if (isM3u8Url(details.redirectUrl) && details.tabId > 0) {
                addUrl(details.tabId, details.redirectUrl, details.initiator || '');
            }
        },
        { urls: ['<all_urls>'] },
        []
    );

    /** @type {any} */ (chrome.webRequest.onHeadersReceived).addListener(
        (details) => {
            const ct = details.responseHeaders?.find(
                h => h.name.toLowerCase() === 'content-type'
            )?.value;
            if (ct && /mpegurl/i.test(ct) && details.tabId > 0) {
                addUrl(details.tabId, details.url, details.initiator || '');
            }
        },
        { urls: ['<all_urls>'] },
        ['responseHeaders']
    );
}

setupWebRequestListener();
detectReady = restoreUrls().then(seedTabOrigins).catch(() => {});

// ========== Multi-tab Query ==========
async function getAllDetectedUrls() {
    await detectReady;

    const tabs = [];
    const seenTabs = new Set();

    for (const [tabId, perTab] of detectedUrls) {
        if (perTab.size === 0) continue;
        seenTabs.add(Number(tabId));

        const entries = [...perTab.entries()].map(([url, entry]) => ({
            url,
            origin: entry.origin || '',
            title: entry.title || '',
            lastSeen: entry.lastSeen || 0
        }));

        tabs.push({
            tabId: Number(tabId),
            closed: closedTabs.has(Number(tabId)),
            entries,
            urls: entries.map(e => e.url),
            activity: activityOf(Number(tabId)),
            debug: (recentMedia.get(Number(tabId)) || []).slice(-5)
        });
    }

    // 只看到过疑似媒体请求、没识别出播放列表的标签页也返回，便于排查「为什么没识别」
    for (const [tabId, list] of recentMedia) {
        const id = Number(tabId);
        if (seenTabs.has(id) || !list || list.length === 0) continue;
        tabs.push({
            tabId: id,
            closed: closedTabs.has(id),
            entries: [],
            urls: [],
            activity: activityOf(id),
            debug: list.slice(-5)
        });
    }

    return { success: true, tabs, orphans: orphanMedia.slice(-5) };
}

// ========== 捕获诊断 ==========
// 记录最近看到的「疑似媒体」请求：用来区分「请求根本没被看到」和「看到了但识别/校验丢了」
const RECENT_MEDIA_MAX = 10;
const recentMedia = new Map();   // tabId → [{ url, captured, at }]
let orphanMedia = [];            // tabId <= 0 的媒体请求（worker 发起等）

function looksMediaLike(url) {
    return /\.(m3u8|m3u|mpd|mp4|m4s|ts)(\?|#|$)/i.test(url) ||
           /[/?&=_-](m3u8|m3u|mpd|hls)([/?&#=_-]|$)/i.test(url) ||
           /(manifest|playlist)/i.test(url);
}

function noteRecentMedia(tabId, url, captured) {
    if (!url) return;
    if (!captured && !looksMediaLike(url)) return;

    const item = { url, captured: !!captured, at: Date.now() };

    if (!tabId || tabId <= 0) {
        orphanMedia.push(item);
        if (orphanMedia.length > RECENT_MEDIA_MAX) orphanMedia = orphanMedia.slice(-RECENT_MEDIA_MAX);
        return;
    }

    let list = recentMedia.get(tabId);
    if (!list) {
        list = [];
        recentMedia.set(tabId, list);
    }
    list.push(item);
    if (list.length > RECENT_MEDIA_MAX) list.splice(0, list.length - RECENT_MEDIA_MAX);
}

// ========== Download State ==========
let progressPort = null;
let downloadQueue = []; // [{ taskId, url, tabId, videoName, status, percentage, cancelled }]

const TASK_TIMEOUT_MS = 30 * 60 * 1000;
const SEGMENT_TIMEOUT_MS = 30000;
const PROXY_BATCH_SIZE = 3;

// 暂停上限：必须小于 TASK_TIMEOUT_MS，否则暂停期间直连的 start 请求会先超时
let PAUSE_MAX_MS = 20 * 60 * 1000;

let taskSeq = 0;

function nextTaskId(url) {
    taskSeq += 1;
    return `${url}#${taskSeq}`;
}

// 同一个视频换了 token 也算「已在队列」，避免重复下载
function findTaskByUrl(url) {
    const key = mediaKeyFor(url);
    return downloadQueue.find(t =>
        mediaKeyFor(t.url) === key &&
        (t.status === 'active' || t.status === 'queued' || t.status === 'paused' ||
            t.status === 'cancelling' || t.status === 'saving')
    );
}

function queueSnapshot() {
    return downloadQueue.map(t => ({
        taskId: t.taskId,
        url: t.url,
        mediaKey: mediaKeyFor(t.url),
        tabId: t.tabId,
        videoName: t.videoName,
        status: t.status,
        phase: t.phase || 'preparing',
        percentage: t.percentage
    }));
}

function persistQueue() {
    chrome.storage.session.set({ [KEYS.QUEUE]: queueSnapshot() }).catch(() => {});
}

// SW 被回收后，队列里的任务都是孤儿：不假装还能续传，明确告知
async function restoreQueue() {
    try {
        const data = await chrome.storage.session.get(KEYS.QUEUE);
        const saved = Array.isArray(data[KEYS.QUEUE]) ? /** @type {any[]} */ (data[KEYS.QUEUE]) : [];
        const orphan = saved.find(t =>
            t.status === 'active' || t.status === 'paused' ||
            t.status === 'cancelling' || t.status === 'saving'
        );
        if (orphan) {
            // 被 SW 生命周期打断，不是用户的错，不该记成「下载失败」
            // 先把中断历史写进 storage，再清队列；否则 popup 重开时可能先读到旧历史
            await notifyTaskFinished({
                ...orphan,
                outcome: 'interrupted',
                errorMessage: orphan.status === 'paused'
                    ? '暂停期间后台被回收，进度已丢失，可重试'
                    : '浏览器回收了后台进程，下载已中断，可重试'
            });
            try {
                await chrome.runtime.sendMessage({ action: MSG.cancelStreamDownload, taskId: orphan.taskId });
            } catch {}
            try {
                await chrome.runtime.sendMessage({ action: MSG.abortProxyTask, taskId: orphan.taskId });
            } catch {}
        }
    } catch (e) {
        warn('restoreQueue failed:', e);
    } finally {
        downloadQueue = [];
        persistQueue();
    }
}

// ========== Message Handlers ==========
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    switch (message.action) {
        case MSG.getAllDetectedUrls:
            getAllDetectedUrls()
                .then(result => sendResponse(result))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;

        case MSG.deleteDetectedUrl: {
            // 按 mediaKey 跨标签页删：同一视频的 master/变体/音轨要一起走，否则下次打开会「复活」
            const { mediaKey, targetUrl } = message;
            for (const [, perTab] of detectedUrls) {
                for (const url of [...perTab.keys()]) {
                    if (mediaKey ? mediaKeyFor(url) === mediaKey : url === targetUrl) {
                        perTab.delete(url);
                    }
                }
            }
            for (const [tabId, perTab] of [...detectedUrls]) {
                if (perTab.size === 0) {
                    detectedUrls.delete(tabId);
                    closedTabs.delete(tabId);
                }
            }
            scheduleFlush();
            sendResponse({ success: true });
            return true;
        }

        case MSG.clearHistory: {
            // 必须由 SW 清：它还持有 historyCache，否则下次 recordHistory 会把旧记录整体写回
            historyCache = {};
            historyChain = Promise.resolve();
            chrome.storage.local.remove(KEYS.HISTORY)
                .catch((e) => warn('clear history failed:', e))
                .finally(() => sendResponse({ success: true }));
            return true;
        }

        case MSG.downloadM3U8: {
            const url = message.m3u8Url;
            if (!url) {
                sendResponse({ success: false, error: '缺少播放列表地址' });
                return true;
            }
            if (findTaskByUrl(url)) {
                const existing = findTaskByUrl(url);
                sendResponse({ success: true, alreadyQueued: true, taskId: existing.taskId });
                return true;
            }
            downloadM3U8Video(url, message.videoName, message.tabId)
                .then(result => sendResponse(result))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;
        }

        case MSG.checkDownloadStatus:
            // SW 刚醒时先等队列恢复完成，避免把半恢复状态回给 popup
            queueReady.then(() => sendResponse({
                isDownloading: downloadQueue.length > 0,
                queue: queueSnapshot()
            }));
            return true;

        case MSG.cancelDownload:
            cancelDownload(message.taskId)
                .then(() => sendResponse({ success: true }))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;

        case MSG.pauseDownload:
            pauseDownload(message.taskId)
                .then(res => sendResponse(res))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;

        case MSG.resumeDownload:
            resumeDownload(message.taskId)
                .then(res => sendResponse(res))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;

        case MSG.keepalive:
            // offscreen 在任务期间定期发来，仅用于重置 SW 空闲计时
            sendResponse({ success: true });
            return true;
    }
});

// offscreen 的进度通道（与上面的动作通道分开，互不干扰）
chrome.runtime.onMessage.addListener((message, sender) => {
    if (message.action !== MSG.streamDownloadProgress) return false;
    if (sender.id !== chrome.runtime.id) return false;
    handleOffscreenProgress(message.data);
    return false;
});

function handleOffscreenProgress(data) {
    if (!data || !data.type) return;
    const task = data.taskId ? downloadQueue.find(t => t.taskId === data.taskId) : null;

    if (data.type === 'progress') {
        if (!task) return;
        task.percentage = Math.max(task.percentage, data.percentage || 0);
        persistQueue();
        sendQueueUpdate();
        if (progressPort) {
            try {
                progressPort.postMessage({
                    type: 'progress',
                    taskId: task.taskId,
                    url: task.url,
                    mediaKey: mediaKeyFor(task.url),
                    percentage: task.percentage,
                    message: data.message
                });
            } catch {}
        }
    } else if (data.type === 'error') {
        // offscreen 的兜底错误；任务本身的失败会通过消息响应返回，这里只记录
        warn('offscreen reported error:', data.error);
    }
}

chrome.tabs.onRemoved.addListener((tabId) => {
    // 关标签页不再丢条目：保留并标记「已关闭」，随浏览器退出自然清空
    mediaActivity.delete(tabId);
    tabTopOrigin.delete(tabId);
    if (detectedUrls.has(tabId)) {
        closedTabs.add(tabId);
        scheduleFlush();
    }
});

// ========== Download Core ==========
function sendQueueUpdate() {
    if (!progressPort) return;
    try {
        progressPort.postMessage({
            type: 'queueUpdate',
            queue: queueSnapshot()
        });
    } catch {}
}

// 显式终态：popup 不再靠百分比/队列消失去猜结果
function notifyTaskFinished(task) {
    const written = recordHistory(task, task.outcome, task.errorMessage);

    if (!progressPort) return written;
    try {
        progressPort.postMessage({
            type: 'taskFinished',
            taskId: task.taskId,
            url: task.url,
            mediaKey: mediaKeyFor(task.url),
            outcome: task.outcome || 'failed',
            error: task.errorMessage || null,
            filename: task.filename || null,
            live: !!task.live
        });
    } catch {}
    return written;
}

// ========== Download History ==========
// 存 storage.local：关掉 popup、重启浏览器后仍能标出「已下载」
const HISTORY_VERSION = 1;
const HISTORY_MAX = 200;
const HISTORY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

let historyCache = null;
let historyChain = Promise.resolve();

async function loadHistory() {
    if (historyCache) return historyCache;
    try {
        const data = await chrome.storage.local.get(KEYS.HISTORY);
        historyCache = data[KEYS.HISTORY] || {};
    } catch {
        historyCache = {};
    }
    return historyCache;
}

// 串行写入：两个任务几乎同时完成时不会互相覆盖
function recordHistory(task, outcome, error) {
    if (outcome !== 'downloaded' && outcome !== 'failed' && outcome !== 'interrupted') return;

    const key = FreeDlMedia.historyKeyFor(task.url);
    if (!key) return;

    historyChain = historyChain.then(async () => {
        const all = await loadHistory();
        all[key] = {
            v: HISTORY_VERSION,
            name: task.videoName || '',
            filename: task.filename || '',
            at: Date.now(),
            ok: outcome === 'downloaded',
            outcome,
            live: !!task.live,
            error: outcome === 'downloaded' ? '' : (error || '')
        };

        const now = Date.now();
        const pruned = Object.fromEntries(
            Object.entries(all)
                .filter(([, entry]) => entry && now - (entry.at || 0) <= HISTORY_TTL_MS)
                .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
                .slice(0, HISTORY_MAX)
        );

        historyCache = pruned;
        await chrome.storage.local.set({ [KEYS.HISTORY]: pruned });
    }).catch(() => {
        // 写历史失败不能影响下载本身
    });
    return historyChain;
}

async function downloadM3U8Video(m3u8Url, videoName, tabId) {
    const task = {
        taskId: nextTaskId(m3u8Url),
        url: m3u8Url,
        tabId,
        videoName,
        // 暂停中的任务仍占着唯一的传输位，新下载排队等它继续/取消
        status: downloadQueue.some(t => t.status === 'active' || t.status === 'paused')
            ? 'queued' : 'active',
        phase: 'preparing',
        percentage: 0,
        cancelled: false
    };

    downloadQueue.push(task);
    persistQueue();
    sendQueueUpdate();

    if (task.status === 'active') startActualDownload(task).catch(() => {});
    return { success: true, taskId: task.taskId };
}

// ========== Playlist Fetch ==========
const PLAYLIST_TIMEOUT_MS = 30000;

function withTimeout(promise, ms, label = '操作') {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}超时`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 直连（带 cookie）→ content script 代理（带页面 Referer）。两条都失败时把原因一起抛出
async function fetchPlaylistText(url, tabId) {
    const errors = [];

    try {
        const response = await fetch(url, {
            method: 'GET',
            credentials: 'include',
            cache: 'no-cache',
            signal: AbortSignal.timeout(PLAYLIST_TIMEOUT_MS)
        });
        if (!response.ok) {
            errors.push(`直连 HTTP ${response.status}`);
        } else {
            const text = await response.text();
            if (/^\s*#EXTM3U/.test(text)) return { text, viaProxy: false };
            errors.push('直连 返回的不是 m3u8');
        }
    } catch (e) {
        errors.push(`直连 ${e.message}`);
    }

    if (tabId) {
        try {
            const res = await withTimeout(
                chrome.tabs.sendMessage(tabId, { action: MSG.fetchM3U8, url }),
                PLAYLIST_TIMEOUT_MS,
                '代理请求'
            );
            if (res?.success) return { text: res.text, viaProxy: true };
            errors.push(`代理 ${res?.error || '无响应'}`);
        } catch (e) {
            errors.push(`代理 ${e.message}`);
        }
    }

    throw new Error(`获取播放列表失败（${errors.join('；')}）`);
}

// 密钥和分片一样会遇到鉴权：直连 → content script 代理
async function fetchKeyBase64(uri, tabId) {
    const errors = [];

    try {
        const res = await fetch(uri, {
            credentials: 'include',
            cache: 'no-cache',
            signal: AbortSignal.timeout(PLAYLIST_TIMEOUT_MS)
        });
        if (res.ok) {
            const buf = await res.arrayBuffer();
            if (buf.byteLength !== 16) throw new Error(`密钥长度异常（${buf.byteLength} 字节）`);
            return bytesToBase64(new Uint8Array(buf));
        }
        errors.push(`直连 HTTP ${res.status}`);
    } catch (e) {
        errors.push(`直连 ${e.message}`);
    }

    if (tabId) {
        try {
            const res = await withTimeout(
                chrome.tabs.sendMessage(tabId, { action: MSG.fetchSegment, url: uri }),
                SEGMENT_TIMEOUT_MS,
                '密钥请求'
            );
            if (res?.success && res.base64) return res.base64;
            errors.push(`代理 ${res?.error || '无响应'}`);
        } catch (e) {
            errors.push(`代理 ${e.message}`);
        }
    }

    throw new Error(`密钥获取失败（${errors.join('；')}）`);
}

// 落盘前的最后一道兜底：页面标题里常见的 : ? / | 以及 Windows 保留名都会让
// chrome.downloads.download 报「Invalid filename」
function safeFileName(name) {
    let out = String(name || '')
        .replace(/[\u0000-\u001f\\/:*?"<>|]+/g, '_')
        .replace(/\s+/g, ' ')
        .replace(/^[.\s]+/, '')
        .replace(/[.\s]+$/, '')
        .trim()
        .slice(0, 120)
        .trim();

    if (!out) return 'video';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(out)) out = `_${out}`;
    return out;
}

async function startActualDownload(task) {
    const { url, videoName, tabId } = task;

    try {
        let playlistUrl = url;
        let fetched = await fetchPlaylistText(url, tabId);

        // master playlist：先取最高码率的子播放列表，再解析分片
        if (isMasterPlaylist(fetched.text)) {
            const bestVariantUrl = resolveMasterPlaylist(fetched.text, url);
            if (!bestVariantUrl) throw new Error('主播放列表中没有可用的码率');
            fetched = await fetchPlaylistText(bestVariantUrl, tabId);
            playlistUrl = bestVariantUrl;
        }

        const segments = parseM3U8(fetched.text, playlistUrl);
        if (segments.length === 0) {
            throw new Error('M3U8 文件中未找到有效的视频片段');
        }

        // 暂停需要知道走哪条通道（代理路径的分片由正在等待的循环持有）
        task.transport = (fetched.viaProxy && tabId) ? 'proxy' : 'offscreen';
        task.phase = 'downloading';
        sendQueueUpdate();

        // 没有 ENDLIST 的清单是直播：内容会持续变化，历史里需要降级标注
        task.live = !/#EXT-X-ENDLIST/i.test(fetched.text);

        // AES-128：把用到的密钥先取回来（同一 URI 只取一次），再交给下载器解密
        const keyCache = new Map();
        for (const seg of segments) {
            if (seg.isInit || !seg.keyUri) continue;
            if (!keyCache.has(seg.keyUri)) {
                keyCache.set(seg.keyUri, await fetchKeyBase64(seg.keyUri, tabId));
            }
            seg.keyBase64 = keyCache.get(seg.keyUri);
        }

        const filename = `${safeFileName(videoName)}.mp4`;
        task.filename = filename;
        if (task.transport === 'proxy') {
            await downloadViaContentScript(tabId, segments, filename, task);
        } else {
            await downloadViaOffscreen(segments.map(s => ({
                url: s.url,
                keyBase64: s.keyBase64 || null,
                ivHex: s.ivHex || null
            })), filename, task);
        }

        task.outcome = 'downloaded';

    } catch (error) {
        const cancelled = task.cancelled || error.name === 'AbortError';
        task.outcome = cancelled ? 'cancelled' : (task.interrupted ? 'interrupted' : 'failed');
        // 暂停超时是「主动中断」，错误文案用 interruptReason，而不是撤销流的内部错误
        task.errorMessage = cancelled
            ? null
            : (task.interrupted && task.interruptReason ? task.interruptReason : error.message);

        if (cancelled) {
            log('Download cancelled:', url);
        } else {
            warn('Download failed:', error);
            reportTaskError(task, task.errorMessage);
        }
    } finally {
        clearPauseTimer(task);
        notifyTaskFinished(task);
        downloadQueue = downloadQueue.filter(t => t.taskId !== task.taskId);
        persistQueue();

        const next = downloadQueue.find(t => t.status === 'queued');
        if (next) {
            next.status = 'active';
            next.percentage = 0;
            sendQueueUpdate();
            persistQueue();
            startActualDownload(next).catch(() => {});
        } else {
            sendQueueUpdate();
        }
    }
}

async function cancelDownload(taskId) {
    await queueReady;

    const task = downloadQueue.find(t => t.taskId === taskId);
    if (!task) return; // 已经结束的任务不报错

    // 已经在写文件：取消会造成「取消了但文件其实已保存」的错位，直接拒绝
    if (task.status === 'saving') {
        throw new Error('正在保存文件，无法取消');
    }

    task.cancelled = true;
    clearPauseTimer(task);

    if (task.status === 'queued') {
        downloadQueue = downloadQueue.filter(t => t.taskId !== taskId);
        persistQueue();
        sendQueueUpdate();
        return;
    }

    // 活跃任务：保留在队列里（状态改为 cancelling），由 startActualDownload 的
    // finally 统一推进下一个任务，避免这里删掉后没人推进队列
    task.status = 'cancelling';
    persistQueue();
    sendQueueUpdate();

    // 暂停中的任务：唤醒等待，让下载循环走到取消分支
    task.resumeWaiters?.reject(new DOMException('Cancelled', 'AbortError'));
    task.resumeWaiters = null;

    try {
        await chrome.runtime.sendMessage({ action: MSG.cancelStreamDownload, taskId });
    } catch {}
    try {
        await chrome.runtime.sendMessage({ action: MSG.abortProxyTask, taskId });
    } catch {}
}

// ========== Pause / Resume ==========
function clearPauseTimer(task) {
    if (task.pauseTimer) {
        clearTimeout(task.pauseTimer);
        task.pauseTimer = null;
    }
}

function startPauseTimer(task) {
    clearPauseTimer(task);
    task.pauseTimer = setTimeout(() => {
        interruptPausedTask(task).catch(() => {});
    }, PAUSE_MAX_MS);
}

async function pauseDownload(taskId) {
    await queueReady;

    const find = () => downloadQueue.find(t => t.taskId === taskId);
    const task = find();
    if (!task) return { success: false, error: '该下载已不在队列（后台可能被回收）' };
    if (task.status === 'paused') return { success: true };
    if (task.status !== 'active') return { success: false, error: '当前状态不能暂停' };
    // 播放列表还没取完：此时没有 offscreen 可以保活，直接提示稍后再试
    if (!task.transport) return { success: false, error: '正在获取播放列表，请稍后再试' };

    if (task.transport === 'offscreen') {
        const res = await sendToOffscreen({ action: MSG.pauseStreamDownload, taskId }, 10000)
            .catch(e => ({ success: false, error: e.message }));

        // 暂停请求返回时，任务可能刚好下载完成并收尾
        const current = find();
        if (!current || current.status !== 'active') {
            return { success: false, error: (res && res.error) || '下载已结束，无法暂停' };
        }
        if (!res || !res.success) {
            return { success: false, error: (res && res.error) || '暂停失败' };
        }

        const total = Number(res.total) || 0;
        const completed = Number(res.completed) || 0;
        if (total > 0) current.percentage = Math.min(99, Math.round(completed / total * 100));
    }

    task.status = 'paused';
    startPauseTimer(task);
    persistQueue();
    sendQueueUpdate();
    return { success: true };
}

async function resumeDownload(taskId) {
    await queueReady;

    const task = downloadQueue.find(t => t.taskId === taskId);
    if (!task) return { success: false, error: '该下载已不在队列（后台可能被回收），可重新下载' };
    if (task.status !== 'paused') return { success: false, error: '任务不在暂停中' };

    clearPauseTimer(task);
    task.status = 'active';
    persistQueue();
    sendQueueUpdate();

    if (task.transport === 'offscreen') {
        // 只是解除 offscreen 的暂停；下载完成仍由原先的 start 流程收尾，
        // 不把 popup 的响应卡在整个剩余下载上
        const res = await sendToOffscreen({ action: MSG.resumeStreamDownload, taskId }, 10000)
            .catch(e => ({ success: false, error: e.message }));
        if (!res || !res.success) {
            const current = downloadQueue.find(t => t.taskId === taskId);
            if (current && current.status === 'active') {
                current.status = 'paused';
                startPauseTimer(current);
                persistQueue();
                sendQueueUpdate();
            }
            return { success: false, error: (res && res.error) || '继续下载失败' };
        }
    } else {
        // 代理路径：唤醒等在某批之前的循环
        const waiter = task.resumeWaiters;
        task.resumeWaiters = null;
        if (waiter) waiter.resolve();
    }

    return { success: true };
}

async function interruptPausedTask(task) {
    if (!task || task.status !== 'paused') return;

    task.interrupted = true;
    task.interruptReason = `暂停超过 ${Math.round(PAUSE_MAX_MS / 60000)} 分钟，已中断，可重新下载`;
    task.status = 'cancelling';
    clearPauseTimer(task);
    persistQueue();
    sendQueueUpdate();

    // 代理路径：唤醒暂停等待，循环会按 interrupted 收尾
    task.resumeWaiters?.reject(new Error(task.interruptReason));
    task.resumeWaiters = null;

    // 直连路径：中止 offscreen 的流；原本挂起的 start 请求会以失败返回，
    // 由 startActualDownload 的 catch 记成 interrupted
    if (task.transport === 'offscreen') {
        try {
            await sendToOffscreen({ action: MSG.cancelStreamDownload, taskId: task.taskId }, 10000);
        } catch {}
    }
}

// 代理路径的暂停点：每批开始前检查；唤醒后再确认取消/中断
function waitWhilePaused(task) {
    if (task.status !== 'paused') return Promise.resolve();
    return new Promise((resolve, reject) => {
        task.resumeWaiters = { resolve, reject };
    }).then(() => {
        if (task.cancelled) throw new DOMException('Cancelled', 'AbortError');
        if (task.interrupted) throw new Error(task.interruptReason || '已中断');
    });
}

// ========== Download Transports ==========
async function sendToOffscreen(message, timeoutMs = 60000) {
    let res;
    try {
        res = await withTimeout(chrome.runtime.sendMessage(message), timeoutMs, 'offscreen 通讯');
    } catch (e) {
        throw new Error(`offscreen ${e.message}`);
    }
    if (!res) throw new Error('offscreen 没有响应');
    return res;
}

// 防盗链分片：页面上下文取字节（base64）→ offscreen 组装
async function downloadViaContentScript(tabId, segments, filename, task) {
    await getOrCreateOffscreenDocument();
    await sendToOffscreen({ action: MSG.beginProxyTask, taskId: task.taskId });

    let completed = 0;

    try {
        for (let i = 0; i < segments.length; i += PROXY_BATCH_SIZE) {
            if (task.cancelled) throw new DOMException('Cancelled', 'AbortError');
            if (task.interrupted) throw new Error(task.interruptReason || '已中断');
            await waitWhilePaused(task);

            const batch = segments.slice(i, i + PROXY_BATCH_SIZE);
            const results = await Promise.allSettled(batch.map(seg =>
                withTimeout(
                    chrome.tabs.sendMessage(tabId, { action: MSG.fetchSegment, url: seg.url }),
                    SEGMENT_TIMEOUT_MS,
                    '分片请求'
                ).then(res => {
                    if (!res?.success) throw new Error(res?.error || '页面未响应');
                    return res.base64;
                })
            ));

            const chunks = [];
            const failures = [];
            results.forEach((r, idx) => {
                if (r.status === 'fulfilled') {
                    const seg = batch[idx];
                    chunks.push({
                        base64: r.value,
                        keyBase64: seg.keyBase64 || null,
                        ivHex: seg.ivHex || null
                    });
                } else {
                    failures.push({ seg: batch[idx], error: r.reason?.message || '未知错误' });
                }
            });

            if (failures.length > 0) {
                const first = failures[0];
                const label = first.seg.isInit ? '初始化段' : '分片';
                throw new Error(`${label}下载失败（本批 ${failures.length}/${batch.length}）：${first.error}`);
            }

            const appended = await sendToOffscreen({
                action: MSG.appendProxyChunks,
                taskId: task.taskId,
                chunks
            });
            if (!appended?.success) throw new Error(appended?.error || '分片解密/追加失败');

            completed += batch.length;
            task.percentage = Math.min(99, Math.round(completed / segments.length * 100));
            persistQueue();
            sendQueueUpdate();
            if (progressPort) {
                try {
                    progressPort.postMessage({
                        type: 'progress',
                        taskId: task.taskId,
                        url: task.url,
                        mediaKey: mediaKeyFor(task.url),
                        percentage: task.percentage,
                        message: `下载中... ${task.percentage}%`
                    });
                } catch {}
            }
        }

        const res = await sendToOffscreen({ action: MSG.finishProxyTask, taskId: task.taskId }, 5 * 60 * 1000);
        if (!res.success || !res.blobUrl) throw new Error(res.error || '组装文件失败');

        await saveBlobUrl(res.blobUrl, filename, task);
    } catch (error) {
        await sendToOffscreen({ action: MSG.abortProxyTask, taskId: task.taskId }).catch(() => {});
        throw error;
    }
}

async function downloadViaOffscreen(segmentUrls, filename, task) {
    await getOrCreateOffscreenDocument();

    const res = await sendToOffscreen({
        action: MSG.startStreamDownload,
        taskId: task.taskId,
        segments: segmentUrls,
        filename
    }, TASK_TIMEOUT_MS);

    if (!res.success) throw new Error(res.error || '下载失败');
    const blobUrl = res.result?.finalBlobUrl;
    if (!blobUrl) throw new Error('下载结果缺少文件句柄');

    await saveBlobUrl(blobUrl, filename, task);
}

async function saveBlobUrl(blobUrl, filename, task) {
    // 进入「保存中」：此后不再接受取消
    task.status = 'saving';
    persistQueue();
    sendQueueUpdate();

    let downloadId;
    try {
        downloadId = await chrome.downloads.download({
            url: blobUrl,
            filename,
            saveAs: false,
            conflictAction: 'uniquify'
        });
    } catch (e) {
        warn('chrome.downloads.download failed:', e);
        throw new Error('无法保存文件：' + e.message);
    }

    await waitForDownload(downloadId);

    task.percentage = 100;
    persistQueue();
    sendQueueUpdate();
    chrome.action.setBadgeText({ text: '✓' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#10B981' }).catch(() => {});

    // 文件真正落盘后才释放 Blob URL，避免下载被截断
    cleanupBlobUrls([blobUrl]);
}

function waitForDownload(downloadId, timeoutMs = TASK_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        let settled = false;

        const finish = (fn, arg) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            chrome.downloads.onChanged.removeListener(onChanged);
            fn(arg);
        };

        const onChanged = (delta) => {
            if (delta.id !== downloadId || !delta.state) return;
            if (delta.state.current === 'complete') finish(resolve);
            else if (delta.state.current === 'interrupted') finish(reject, new Error('浏览器下载被中断'));
        };

        const timer = setTimeout(() => finish(reject, new Error('保存文件超时')), timeoutMs);

        chrome.downloads.onChanged.addListener(onChanged);

        // 极端情况下监听器挂上之前就已完成
        chrome.downloads.search({ id: downloadId }).then(items => {
            const state = items && items[0] && items[0].state;
            if (state === 'complete') finish(resolve);
            else if (state === 'interrupted') finish(reject, new Error('浏览器下载被中断'));
        }).catch(() => {});
    });
}

function cleanupBlobUrls(blobUrls) {
    chrome.runtime.sendMessage({ action: MSG.cleanupBlobUrls, blobUrls }).catch(() => {});
}

function reportTaskError(task, message) {
    chrome.storage.session.set({
        lastError: {
            url: task.url,
            videoName: task.videoName,
            error: message,
            at: Date.now()
        }
    }).catch(() => {});
    chrome.action.setBadgeText({ text: '!' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#EF4444' }).catch(() => {});

    if (progressPort) {
        try {
            progressPort.postMessage({
                type: 'error',
                taskId: task.taskId,
                url: task.url,
                error: message
            });
        } catch {}
    }
}

// ========== M3U8 Parser ==========
// ========== Port Connection ==========
chrome.runtime.onConnect.addListener((port) => {
    if (port.name === 'downloadProgress') {
        progressPort = port;
        port.onDisconnect.addListener(() => {
            progressPort = null;
        });
    }
});

chrome.runtime.onSuspend.addListener(() => {
    closeOffscreenDocument();
});

// 消息处理器（暂停/继续/取消）先等队列恢复完成，避免 SW 刚醒时的启动竞态
const queueReady = restoreQueue();

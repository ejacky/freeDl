// background.js - Chrome Extension Service Worker
const DEBUG = true;
const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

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
const detectedUrls = new Map();    // tabId → Set<url>
const pageUrls = new Map();         // tabId → pageUrl
const URL_STORAGE_KEY = 'detectedUrls';
const PAGE_STORAGE_KEY = 'pageUrls';

function persistUrls(tabId) {
    if (!detectedUrls.has(tabId)) return;
    const urls = Array.from(detectedUrls.get(tabId));
    chrome.storage.session.get(URL_STORAGE_KEY).then(data => {
        const all = data[URL_STORAGE_KEY] || {};
        all[tabId] = urls;
        return chrome.storage.session.set({ [URL_STORAGE_KEY]: all });
    }).catch(() => {});
    // 同步持久化 pageUrl
    if (pageUrls.has(tabId)) {
        chrome.storage.session.get(PAGE_STORAGE_KEY).then(data => {
            const all = data[PAGE_STORAGE_KEY] || {};
            all[tabId] = pageUrls.get(tabId);
            return chrome.storage.session.set({ [PAGE_STORAGE_KEY]: all });
        }).catch(() => {});
    }
}

function addUrl(tabId, url, pageUrl = '') {
    if (tabId <= 0 || !url) return;
    const isFirst = !detectedUrls.has(tabId);
    if (isFirst) {
        detectedUrls.set(tabId, new Set());
    }
    detectedUrls.get(tabId).add(url);
    if (pageUrl && !pageUrls.has(tabId)) {
        pageUrls.set(tabId, pageUrl);
    }
    persistUrls(tabId);

    // 首次检测到 m3u8 时点亮扩展图标
    if (isFirst) {
        chrome.action.setIcon({
            tabId,
            path: { 16: 'icons/icon-16-up.png' }
        }).catch(() => {});
    }
}

async function restoreUrls() {
    try {
        const data = await chrome.storage.session.get([URL_STORAGE_KEY, PAGE_STORAGE_KEY]);
        const urlAll = data[URL_STORAGE_KEY] || {};
        for (const [tid, urls] of Object.entries(urlAll)) {
            if (Array.isArray(urls) && urls.length > 0) {
                detectedUrls.set(Number(tid), new Set(urls));
            }
        }
        const pageAll = data[PAGE_STORAGE_KEY] || {};
        for (const [tid, pageUrl] of Object.entries(pageAll)) {
            pageUrls.set(Number(tid), pageUrl);
        }
    } catch (e) {
        warn('restoreUrls failed:', e);
    }
}

function isM3u8Url(url) {
    if (!url || typeof url !== 'string') return false;
    return /\.(m3u8|hls)([?#]|$)/i.test(url) ||
           /\/(playlist|index|master|stream)\.m3u8/i.test(url) ||
           /\/(hls|stream|playlist|manifest)\//i.test(url);
}

function setupWebRequestListener() {
    chrome.webRequest.onBeforeRequest.addListener(
        (details) => {
            if (isM3u8Url(details.url) && details.tabId > 0) {
                addUrl(details.tabId, details.url, details.initiator || '');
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

    chrome.webRequest.onHeadersReceived.addListener(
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
restoreUrls();

// ========== Multi-tab Query ==========
async function getAllDetectedUrls() {
    const tabs = [];
    for (const [tabId, urlSet] of detectedUrls) {
        if (urlSet.size === 0) continue;
        tabs.push({
            tabId: Number(tabId),
            pageUrl: pageUrls.get(tabId) || '',
            urls: Array.from(urlSet)
        });
    }
    // 也补一下 session 里有但内存没有的（SW 重启后未访问过的 tab）
    try {
        const data = await chrome.storage.session.get([URL_STORAGE_KEY, PAGE_STORAGE_KEY]);
        const urlAll = data[URL_STORAGE_KEY] || {};
        const pageAll = data[PAGE_STORAGE_KEY] || {};
        for (const [tid, urls] of Object.entries(urlAll)) {
            const id = Number(tid);
            if (!detectedUrls.has(id) && Array.isArray(urls) && urls.length > 0) {
                tabs.push({
                    tabId: id,
                    pageUrl: pageAll[tid] || '',
                    urls
                });
            }
        }
    } catch {}
    return { success: true, tabs };
}

// ========== Download State ==========
let progressPort = null;
let downloadQueue = []; // [{ taskId, url, tabId, videoName, status: 'active'|'queued', percentage: 0 }]

// ========== Message Handlers ==========
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const tabId = sender.tab?.id;

    switch (message.action) {
        case 'highlightIcon':
            if (tabId && message.count > 0) {
                chrome.action.setIcon({
                    tabId,
                    path: { 16: 'icons/icon-16-up.png' }
                });
            }
            sendResponse({ success: true });
            return true;

        case 'getDetectedUrls':
            if (!tabId) {
                sendResponse({ success: true, urls: [] });
                return true;
            }
            if (detectedUrls.has(tabId)) {
                sendResponse({ success: true, urls: Array.from(detectedUrls.get(tabId)) });
                return true;
            }
            // Fallback: restore from session storage
            chrome.storage.session.get(URL_STORAGE_KEY).then(data => {
                const all = data[URL_STORAGE_KEY] || {};
                const urls = all[tabId] || [];
                if (urls.length > 0) detectedUrls.set(tabId, new Set(urls));
                sendResponse({ success: true, urls });
            }).catch(() => sendResponse({ success: true, urls: [] }));
            return true;

        case 'clearDetectedUrls': {
            const targetTab = message.tabId || tabId;
            if (targetTab) {
                detectedUrls.delete(targetTab);
                pageUrls.delete(targetTab);
                chrome.storage.session.get([URL_STORAGE_KEY, PAGE_STORAGE_KEY]).then(data => {
                    const urlAll = data[URL_STORAGE_KEY] || {};
                    const pageAll = data[PAGE_STORAGE_KEY] || {};
                    delete urlAll[targetTab];
                    delete pageAll[targetTab];
                    return chrome.storage.session.set({ [URL_STORAGE_KEY]: urlAll, [PAGE_STORAGE_KEY]: pageAll });
                }).catch(() => {});
            }
            sendResponse({ success: true });
            return true;
        }

        case 'getAllDetectedUrls':
            getAllDetectedUrls().then(result => sendResponse(result)).catch(() => sendResponse({ success: true, tabs: [] }));
            return true;

        case 'deleteDetectedUrl': {
            const { targetTabId, targetUrl } = message;
            if (targetTabId && targetUrl && detectedUrls.has(targetTabId)) {
                detectedUrls.get(targetTabId).delete(targetUrl);
                if (detectedUrls.get(targetTabId).size === 0) {
                    detectedUrls.delete(targetTabId);
                    pageUrls.delete(targetTabId);
                }
                persistUrls(targetTabId);
            }
            sendResponse({ success: true });
            return true;
        }

        case 'downloadM3U8':
            downloadM3U8Video(message.m3u8Url, message.videoName, message.tabId)
                .then(() => sendResponse({ success: true }))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;

        case 'checkDownloadStatus':
            sendResponse({
                isDownloading: downloadQueue.length > 0,
                queue: downloadQueue.map(t => ({ taskId: t.taskId, url: t.url, status: t.status, percentage: t.percentage }))
            });
            return true;

        case 'cancelDownload':
            cancelDownload(message.taskId)
                .then(() => sendResponse({ success: true }))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    detectedUrls.delete(tabId);
    pageUrls.delete(tabId);
    chrome.storage.session.get([URL_STORAGE_KEY, PAGE_STORAGE_KEY]).then(data => {
        const urlAll = data[URL_STORAGE_KEY] || {};
        const pageAll = data[PAGE_STORAGE_KEY] || {};
        let changed = false;
        if (urlAll[tabId]) { delete urlAll[tabId]; changed = true; }
        if (pageAll[tabId]) { delete pageAll[tabId]; changed = true; }
        if (changed) {
            chrome.storage.session.set({ [URL_STORAGE_KEY]: urlAll, [PAGE_STORAGE_KEY]: pageAll });
        }
    }).catch(() => {});
});

// ========== Download Core ==========
function sendQueueUpdate() {
    if (!progressPort) return;
    try {
        progressPort.postMessage({
            type: 'queueUpdate',
            queue: downloadQueue.map(t => ({
                taskId: t.taskId, url: t.url, status: t.status, percentage: t.percentage
            }))
        });
    } catch {}
}

async function downloadM3U8Video(m3u8Url, videoName, tabId) {
    const taskId = m3u8Url;
    const activeCount = downloadQueue.filter(t => t.status === 'active').length;

    if (activeCount === 0) {
        // 无活跃任务，直接启动
        const task = { taskId, url: m3u8Url, tabId, videoName, status: 'active', percentage: 0 };
        downloadQueue.push(task);
        sendQueueUpdate();
        startActualDownload(task).catch(() => {});
        return;
    }

    // 已有活跃任务，排队
    const task = { taskId, url: m3u8Url, tabId, videoName, status: 'queued', percentage: 0 };
    downloadQueue.push(task);
    sendQueueUpdate();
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

// 用内容判断，而不是用解析结果的形状判断：master playlist 解析不出片段
function isMasterPlaylist(content) {
    return /^\s*#EXT-X-STREAM-INF:/m.test(content);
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
                chrome.tabs.sendMessage(tabId, { action: 'fetchM3U8', url }),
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

        const filename = `${videoName}.mp4`;
        if (fetched.viaProxy && tabId) {
            await downloadViaContentScript(tabId, segments, filename, task);
        } else {
            await downloadViaOffscreen(segments.map(s => s.url), filename, task);
        }

    } catch (error) {
        if (error.name === 'AbortError' || error.message?.includes('cancelled')) {
            log('Download cancelled:', url);
        } else {
            warn('Download failed:', error);
            if (progressPort) {
                progressPort.postMessage({ type: 'error', taskId: task.taskId, error: error.message });
            }
        }
    } finally {
        // 移除已完成/失败/取消的任务
        downloadQueue = downloadQueue.filter(t => t.taskId !== task.taskId);
        // 启动下一个排队任务
        const next = downloadQueue.find(t => t.status === 'queued');
        if (next) {
            next.status = 'active';
            next.percentage = 0;
            sendQueueUpdate();
            startActualDownload(next).catch(() => {});
        } else {
            sendQueueUpdate();
        }
    }
}

async function cancelDownload(taskId) {
    const task = downloadQueue.find(t => t.taskId === taskId);
    if (!task) throw new Error('任务未找到');

    if (task.status === 'queued') {
        downloadQueue = downloadQueue.filter(t => t.taskId !== taskId);
        sendQueueUpdate();
        return;
    }

    // 活跃任务：从队列中移除（content script 代理会在循环中检测到并停止）
    downloadQueue = downloadQueue.filter(t => t.taskId !== taskId);
    sendQueueUpdate();

    // 尝试通知 offscreen 取消（兼容旧路径）
    try {
        await chrome.runtime.sendMessage({ action: 'cancelStreamDownload' });
    } catch {}
}

function resolveMasterPlaylist(content, baseUrl) {
    const lines = content.split('\n').map(l => l.trim()).filter(Boolean);
    const variants = [];
    let lastStreamInfo = null;

    for (const line of lines) {
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
            lastStreamInfo = line;
        } else if (!line.startsWith('#') && lastStreamInfo) {
            const bandwidthMatch = lastStreamInfo.match(/BANDWIDTH=(\d+)/);
            const variantUrl = resolveUrl(line, baseUrl);
            if (variantUrl) {
                variants.push({
                    url: variantUrl,
                    bandwidth: bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0
                });
            }
            lastStreamInfo = null;
        }
    }

    if (variants.length === 0) return null;
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    return variants[0].url;
}

async function downloadViaContentScript(tabId, segments, filename, task) {
    const BATCH_SIZE = 3;
    const chunks = [];
    let lastReportedPct = -1;

    for (let i = 0; i < segments.length; i += BATCH_SIZE) {
        // 检查是否被取消
        if (!downloadQueue.some(t => t.taskId === task.taskId)) {
            throw new DOMException('Cancelled', 'AbortError');
        }

        const batch = segments.slice(i, i + BATCH_SIZE);
        const promises = batch.map(seg =>
            chrome.tabs.sendMessage(tabId, { action: 'fetchSegment', url: seg.url })
                .then(res => {
                    if (!res.success) throw new Error(res.error);
                    return new Uint8Array(res.buffer);
                })
        );
        const results = await Promise.allSettled(promises);

        for (const result of results) {
            if (result.status !== 'fulfilled' || !result.value) continue;
            chunks.push(result.value);
        }

        const pct = Math.round(Math.min(100, (i + batch.length) / segments.length * 100));
        if (pct !== lastReportedPct) {
            lastReportedPct = pct;
            task.percentage = pct;
            sendQueueUpdate();
            if (progressPort) {
                progressPort.postMessage({
                    type: 'progress',
                    taskId: task.taskId,
                    percentage: pct,
                    message: `下载中... ${pct}%`
                });
            }
        }
    }

    const finalBlob = new Blob(chunks, { type: 'video/mp4' });
    const blobUrl = URL.createObjectURL(finalBlob);

    await chrome.downloads.download({
        url: blobUrl,
        filename,
        saveAs: false,
        conflictAction: 'uniquify'
    });

    URL.revokeObjectURL(blobUrl);
}

async function downloadViaOffscreen(segmentUrls, filename, task) {
    await getOrCreateOffscreenDocument();

    const result = await new Promise((resolve, reject) => {
        const listener = (message, sender) => {
            if (message.action !== 'streamDownloadProgress' || sender.id !== chrome.runtime.id) {
                return false;
            }

            const data = message.data;
            if (data.type === 'downloadComplete') {
                chrome.runtime.onMessage.removeListener(listener);
                // 标记完成
                task.percentage = 100;
                sendQueueUpdate();
                resolve(data);
            } else if (data.type === 'progress') {
                task.percentage = data.percentage || 0;
                sendQueueUpdate();
                if (progressPort) {
                    progressPort.postMessage({
                        type: 'progress',
                        taskId: task.taskId,
                        percentage: task.percentage,
                        message: data.message
                    });
                }
            } else if (data.type === 'error') {
                chrome.runtime.onMessage.removeListener(listener);
                reject(new Error(data.error));
            }
            return true;
        };

        chrome.runtime.onMessage.addListener(listener);

        chrome.runtime.sendMessage({
            action: 'startStreamDownload',
            segments: segmentUrls,
            filename
        });

        setTimeout(() => {
            chrome.runtime.onMessage.removeListener(listener);
            reject(new Error('下载超时'));
        }, 30 * 60 * 1000);
    });

    if (result.finalBlobUrl) {
        try {
            await chrome.downloads.download({
                url: result.finalBlobUrl,
                filename,
                saveAs: false,
                conflictAction: 'uniquify'
            });
        } catch (e) {
            warn('Chrome download failed:', e);
            throw new Error('触发浏览器下载失败');
        }
    }

    // Cleanup blob URLs
    if (result.blobUrls?.length) {
        chrome.runtime.sendMessage({
            action: 'cleanupBlobUrls',
            blobUrls: [result.finalBlobUrl, ...result.blobUrls]
        }).catch(() => {});
    }
}

// 交给 WHATWG 解析器：协议相对（//host/x）、大写 scheme、../ 归一化都由它负责
function resolveUrl(url, baseUrl) {
    if (!url || typeof url !== 'string') return null;
    try {
        return new URL(url.trim(), baseUrl).href;
    } catch {
        return null;
    }
}

// ========== M3U8 Parser ==========
function parseM3U8(content, baseUrl) {
    const lines = content.split('\n');
    const segments = [];

    // 加密流与 BYTERANGE 都还没实现：宁可明确报错，也不产出打不开的文件
    if (/#EXT-X-KEY:[^\n]*METHOD=(?!NONE)/i.test(content)) {
        throw new Error('该视频为加密流（EXT-X-KEY），暂不支持');
    }
    if (/#EXT-X-BYTERANGE:/i.test(content)) {
        throw new Error('该清单使用 EXT-X-BYTERANGE 分段，暂不支持');
    }

    // 单趟扫描：EXT-X-MAP 按出现位置入队，多 init 时字节顺序才正确
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        if (line.startsWith('#EXT-X-MAP:')) {
            const mapMatch = line.match(/URI=["']?([^"'\s,]+)["']?/i);
            if (mapMatch) {
                const initUrl = resolveUrl(mapMatch[1], baseUrl);
                if (initUrl) segments.push({ url: initUrl, isInit: true });
            }
            continue;
        }
        if (line.startsWith('#')) continue;

        // 分片行。master playlist 的变体行也长这样，调用方会先用 isMasterPlaylist 拦掉
        const segUrl = resolveUrl(line, baseUrl);
        if (segUrl) segments.push({ url: segUrl, isInit: false });
    }

    // 兜底：清单里没有 #EXTINF 时，接受看起来像分片的行
    if (segments.length === 0) {
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (line && !line.startsWith('#') && /\.(ts|m4s)(\?|$)/i.test(line)) {
                const segUrl = resolveUrl(line, baseUrl);
                if (segUrl) segments.push({ url: segUrl, isInit: false });
            }
        }
    }

    return segments;
}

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

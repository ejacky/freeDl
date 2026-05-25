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

async function startActualDownload(task) {
    const { url, videoName, tabId } = task;

    try {
        const response = await fetch(url, {
            method: 'GET',
            signal: AbortSignal.timeout(30000),
            credentials: 'omit',
            cache: 'no-cache'
        });

        if (!response.ok) {
            throw new Error(`M3U8 文件访问受限 (HTTP ${response.status})`);
        }

        const m3u8Content = await response.text();
        const segmentUrls = parseM3U8(m3u8Content, url);

        if (segmentUrls.length === 0) {
            throw new Error('M3U8 文件中未找到有效的视频片段');
        }

        const filename = `${videoName}.mp4`;
        await downloadViaOffscreen(segmentUrls, filename, task);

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

    // 活跃任务：通知 offscreen 取消
    try {
        await chrome.runtime.sendMessage({ action: 'cancelStreamDownload' });
    } catch {}
    sendQueueUpdate();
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

// ========== M3U8 Parser ==========
function parseM3U8(content, baseUrl) {
    const lines = content.split('\n');
    const segments = [];
    let basePath = baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1);
    let baseOrigin = '';
    try {
        baseOrigin = new URL(baseUrl).origin;
    } catch {
        warn('Invalid base URL:', baseUrl);
    }

    let currentSegmentLine = '';

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();

        if (line.startsWith('#EXTINF:')) {
            currentSegmentLine = line;
        } else if (line && !line.startsWith('#') && currentSegmentLine) {
            let segmentUrl = line;

            if (!segmentUrl.startsWith('http')) {
                if (segmentUrl.startsWith('/')) {
                    segmentUrl = baseOrigin + segmentUrl;
                } else if (segmentUrl.startsWith('../')) {
                    const levels = (segmentUrl.match(/\.\.\//g) || []).length;
                    let path = basePath;
                    for (let l = 0; l < levels; l++) {
                        path = path.replace(/[^\/]*\/$/, '');
                    }
                    segmentUrl = path + segmentUrl.replace(/\.\.\//g, '');
                } else {
                    segmentUrl = basePath + segmentUrl;
                }
            }

            try {
                new URL(segmentUrl);
                segments.push(segmentUrl);
            } catch {
                warn('Invalid segment URL:', segmentUrl);
            }
            currentSegmentLine = '';
        }
    }

    // Fallback: try any non-comment line with .ts
    if (segments.length === 0) {
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed && !trimmed.startsWith('#') && trimmed.includes('.ts')) {
                const url = trimmed.startsWith('http') ? trimmed : basePath + trimmed;
                try {
                    new URL(url);
                    segments.push(url);
                } catch {}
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

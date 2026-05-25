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
const detectedUrls = new Map();
const URL_STORAGE_KEY = 'detectedUrls';

function persistUrls(tabId) {
    if (!detectedUrls.has(tabId)) return;
    const urls = Array.from(detectedUrls.get(tabId));
    chrome.storage.session.get(URL_STORAGE_KEY).then(data => {
        const all = data[URL_STORAGE_KEY] || {};
        all[tabId] = urls;
        return chrome.storage.session.set({ [URL_STORAGE_KEY]: all });
    }).catch(() => {});
}

function addUrl(tabId, url) {
    if (tabId <= 0 || !url) return;
    const isFirst = !detectedUrls.has(tabId);
    if (isFirst) {
        detectedUrls.set(tabId, new Set());
    }
    detectedUrls.get(tabId).add(url);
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
        const data = await chrome.storage.session.get(URL_STORAGE_KEY);
        const all = data[URL_STORAGE_KEY] || {};
        for (const [tid, urls] of Object.entries(all)) {
            if (Array.isArray(urls) && urls.length > 0) {
                detectedUrls.set(Number(tid), new Set(urls));
            }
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
                addUrl(details.tabId, details.url);
            }
        },
        { urls: ['<all_urls>'] },
        []
    );

    chrome.webRequest.onBeforeRedirect.addListener(
        (details) => {
            if (isM3u8Url(details.redirectUrl) && details.tabId > 0) {
                addUrl(details.tabId, details.redirectUrl);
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
                addUrl(details.tabId, details.url);
            }
        },
        { urls: ['<all_urls>'] },
        ['responseHeaders']
    );
}

setupWebRequestListener();
restoreUrls();

// ========== Download State ==========
let progressPort = null;

let currentDownload = {
    isActive: false,
    url: null,
    tabId: null
};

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
                chrome.storage.session.get(URL_STORAGE_KEY).then(data => {
                    const all = data[URL_STORAGE_KEY] || {};
                    delete all[targetTab];
                    return chrome.storage.session.set({ [URL_STORAGE_KEY]: all });
                }).catch(() => {});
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
                isDownloading: currentDownload.isActive,
                downloadUrl: currentDownload.url
            });
            return true;
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    detectedUrls.delete(tabId);
    chrome.storage.session.get(URL_STORAGE_KEY).then(data => {
        const all = data[URL_STORAGE_KEY] || {};
        if (all[tabId]) {
            delete all[tabId];
            return chrome.storage.session.set({ [URL_STORAGE_KEY]: all });
        }
    }).catch(() => {});
});

// ========== Download Core ==========
async function downloadM3U8Video(m3u8Url, videoName, tabId) {
    if (currentDownload.isActive) {
        throw new Error('已有下载任务正在执行，请稍候再试');
    }

    currentDownload = { isActive: true, url: m3u8Url, tabId };

    try {
        const response = await fetch(m3u8Url, {
            method: 'GET',
            signal: AbortSignal.timeout(30000),
            credentials: 'omit',
            cache: 'no-cache'
        });

        if (!response.ok) {
            throw new Error(`M3U8 文件访问受限 (HTTP ${response.status})`);
        }

        const m3u8Content = await response.text();
        const segmentUrls = parseM3U8(m3u8Content, m3u8Url);

        if (segmentUrls.length === 0) {
            throw new Error('M3U8 文件中未找到有效的视频片段');
        }

        const filename = `${videoName}.mp4`;
        await downloadViaOffscreen(segmentUrls, filename);

    } catch (error) {
        warn('Download failed:', error);
        if (progressPort) {
            progressPort.postMessage({ type: 'error', error: error.message });
        }
        throw error;
    } finally {
        currentDownload = { isActive: false, url: null, tabId: null };
    }
}

async function downloadViaOffscreen(segmentUrls, filename) {
    await getOrCreateOffscreenDocument();

    const result = await new Promise((resolve, reject) => {
        const listener = (message, sender) => {
            if (message.action !== 'streamDownloadProgress' || sender.id !== chrome.runtime.id) {
                return false;
            }

            const data = message.data;
            if (data.type === 'downloadComplete') {
                chrome.runtime.onMessage.removeListener(listener);
                resolve(data);
            } else if (data.type === 'progress') {
                if (progressPort) progressPort.postMessage(data);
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

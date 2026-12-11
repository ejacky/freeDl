// offscreen.js - 分片下载与 Blob 组装（唯一能创建 Blob URL 的上下文）
const DEBUG = false;
const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

const BATCH_SIZE = 5;
const SEGMENT_TIMEOUT_MS = 30000;
const SEGMENT_RETRIES = 3;

let currentAbortController = null;
let currentTaskId = null;
let proxyBuffer = null; // { taskId, parts: Uint8Array[], size }

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message.action) {
        case 'startStreamDownload':
            return startStreamDownload(message, sendResponse);

        case 'cancelStreamDownload':
            // 只取消匹配的任务，避免误杀后来者
            if (message.taskId && currentTaskId && message.taskId !== currentTaskId) {
                sendResponse({ success: true, ignored: true });
                return true;
            }
            if (currentAbortController) currentAbortController.abort();
            sendResponse({ success: true });
            return true;

        case 'beginProxyTask':
            proxyBuffer = { taskId: message.taskId, parts: [], size: 0 };
            sendResponse({ success: true });
            return true;

        case 'appendProxyChunks':
            appendProxyChunks(message, sendResponse);
            return true;

        case 'finishProxyTask':
            return finishProxyTask(message, sendResponse);

        case 'abortProxyTask':
            if (proxyBuffer && proxyBuffer.taskId === message.taskId) proxyBuffer = null;
            sendResponse({ success: true });
            return true;

        case 'cleanupBlobUrls':
            handleCleanupBlobUrls(message.blobUrls);
            sendResponse({ success: true });
            return true;

        default:
            // 不认识的 action 一律不回应：扩展里还有 Service Worker 在处理同一条消息，
            // 这里抢答会把 SW 的响应覆盖掉（runtime.sendMessage 是广播，谁先回复谁生效）
            return false;
    }
});

// ========== Stream Download ==========
function startStreamDownload(message, sendResponse) {
    if (currentAbortController) {
        sendResponse({ success: false, error: '已有下载在进行' });
        return true;
    }

    const controller = new AbortController();
    const taskId = message.taskId || null;
    currentAbortController = controller;
    currentTaskId = taskId;

    const respond = (payload) => {
        try {
            sendResponse(payload);
        } catch {}
    };

    downloadToBlob(message.segments, controller.signal, taskId)
        .then(result => respond({ success: true, result }))
        .catch(err => {
            if (err.name !== 'AbortError') warn('Stream download failed:', err);
            respond({ success: false, error: err.message });
        })
        .finally(() => {
            if (currentAbortController === controller) {
                currentAbortController = null;
                currentTaskId = null;
            }
        });

    return true;
}

async function downloadToBlob(segments, abortSignal, taskId) {
    if (!Array.isArray(segments) || segments.length === 0) {
        throw new Error('没有可下载的分片');
    }

    // 兼容旧的纯 URL 数组
    const list = segments.map(s => (typeof s === 'string' ? { url: s } : s));

    log('Starting stream download:', list.length, 'segments');

    const parts = [];
    let totalBytes = 0;
    let completed = 0;
    let lastPct = -1;

    for (let i = 0; i < list.length; i += BATCH_SIZE) {
        if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');

        const batch = list.slice(i, i + BATCH_SIZE);
        const results = await Promise.allSettled(
            batch.map((seg, idx) => downloadSegment(seg, i + idx, abortSignal))
        );

        const failures = [];

        for (let j = 0; j < results.length; j++) {
            const result = results[j];
            if (result.status === 'fulfilled' && result.value) {
                parts.push(result.value);
                totalBytes += result.value.size;
                completed++;
                const pct = Math.min(99, Math.round(completed / list.length * 100));
                if (pct !== lastPct) {
                    lastPct = pct;
                    sendProgress({
                        type: 'progress',
                        taskId,
                        percentage: pct,
                        current: completed,
                        total: list.length,
                        message: `下载中... ${pct}% (${completed}/${list.length})`
                    });
                }
            } else {
                failures.push({
                    index: i + j,
                    error: (result.status === 'rejected' && result.reason && result.reason.message) || '空分片'
                });
            }
        }

        // 任一分片失败即中止：宁可报错，也不产出中段缺失的文件
        if (failures.length > 0) {
            throw new Error(`分片 ${failures[0].index + 1}/${list.length} 下载失败：${failures[0].error}`);
        }
    }

    const blob = new Blob(parts, { type: 'video/mp4' });
    const finalBlobUrl = URL.createObjectURL(blob);

    sendProgress({
        type: 'progress',
        taskId,
        percentage: 100,
        current: segments.length,
        total: segments.length,
        message: '下载完成，正在保存...'
    });

    return { totalSize: blob.size, finalBlobUrl };
}

async function downloadSegment(seg, index, abortSignal, retries = SEGMENT_RETRIES) {
    const url = typeof seg === 'string' ? seg : seg.url;
    const keyBase64 = typeof seg === 'string' ? null : seg.keyBase64;
    const ivHex = typeof seg === 'string' ? null : seg.ivHex;
    let lastError = new Error('分片下载失败');

    for (let attempt = 1; attempt <= retries; attempt++) {
        if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');

        const controller = new AbortController();
        const onExternalAbort = () => controller.abort();
        abortSignal?.addEventListener('abort', onExternalAbort, { once: true });
        const timeoutId = setTimeout(() => controller.abort(), SEGMENT_TIMEOUT_MS);

        try {
            const response = await fetch(url, {
                signal: controller.signal,
                credentials: 'include'
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const blob = await response.blob();
            if (blob.size === 0) throw new Error('空分片');

            if (!keyBase64) return blob;

            // AES-128：解密失败不重试（重试也解不开），直接抛出
            const plain = await decryptBytes(new Uint8Array(await blob.arrayBuffer()), keyBase64, ivHex);
            return new Blob([plain], { type: 'video/mp4' });
        } catch (e) {
            if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
            if (e && e.name === 'DecryptError') throw e;
            lastError = e.name === 'AbortError' ? new Error('请求超时') : e;
            if (attempt === retries) break;
            await sleep(2000 * attempt);
        } finally {
            clearTimeout(timeoutId);
            abortSignal?.removeEventListener('abort', onExternalAbort);
        }
    }

    warn(`Segment ${index + 1} failed after ${retries} attempts:`, lastError.message);
    throw lastError;
}

// ========== AES-128 解密 ==========
const cryptoKeyCache = new Map();

function hexToBytes(hex) {
    const clean = String(hex || '').toLowerCase().padStart(32, '0').slice(-32);
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
        out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
    }
    return out;
}

async function decryptBytes(bytes, keyBase64, ivHex) {
    const keyBytes = base64ToBytes(keyBase64);
    if (keyBytes.byteLength !== 16) throw new Error(`密钥长度异常（${keyBytes.byteLength} 字节）`);

    let key = cryptoKeyCache.get(keyBase64);
    if (!key) {
        key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
        cryptoKeyCache.set(keyBase64, key);
    }

    try {
        const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: hexToBytes(ivHex) }, key, bytes);
        return new Uint8Array(plain);
    } catch (e) {
        const err = new Error(`解密失败：${e.message}`);
        err.name = 'DecryptError';
        throw err;
    }
}

// ========== Proxy Task (content script 取字节，这里解密并组装) ==========
async function appendProxyChunks(message, sendResponse) {
    if (!proxyBuffer || proxyBuffer.taskId !== message.taskId) {
        sendResponse({ success: false, error: '代理任务不存在' });
        return;
    }

    const chunks = Array.isArray(message.chunks) ? message.chunks : [];
    try {
        for (const chunk of chunks) {
            const base64 = typeof chunk === 'string' ? chunk : chunk.base64;
            let bytes = base64ToBytes(base64);

            const keyBase64 = typeof chunk === 'string' ? null : chunk.keyBase64;
            if (keyBase64) bytes = await decryptBytes(bytes, keyBase64, chunk.ivHex);

            proxyBuffer.parts.push(bytes);
            proxyBuffer.size += bytes.byteLength;
        }
        sendResponse({ success: true, size: proxyBuffer.size });
    } catch (e) {
        sendResponse({ success: false, error: e.message });
    }
}

function finishProxyTask(message, sendResponse) {
    if (!proxyBuffer || proxyBuffer.taskId !== message.taskId) {
        sendResponse({ success: false, error: '代理任务不存在' });
        return true;
    }

    const { parts, size } = proxyBuffer;
    proxyBuffer = null;

    if (size === 0) {
        sendResponse({ success: false, error: '没有收到任何分片数据' });
        return true;
    }

    const blob = new Blob(parts, { type: 'video/mp4' });
    const blobUrl = URL.createObjectURL(blob);
    sendResponse({ success: true, blobUrl, size: blob.size });
    return true;
}

function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

// ========== Helpers ==========
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function sendProgress(data) {
    try {
        chrome.runtime.sendMessage({
            action: 'streamDownloadProgress',
            data
        }).catch(() => {});
    } catch {}
}

function handleCleanupBlobUrls(blobUrls) {
    if (!Array.isArray(blobUrls)) return;
    for (const url of blobUrls) {
        try { URL.revokeObjectURL(url); } catch {}
    }
}

window.addEventListener('error', (event) => {
    sendProgress({
        type: 'error',
        taskId: currentTaskId,
        error: event.error?.message || 'Unknown offscreen error'
    });
});

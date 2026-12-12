// offscreen.js - 分片下载与 Blob 组装（唯一能创建 Blob URL 的上下文）
// 依赖 shared/protocol.js、shared/base64.js（见 offscreen.html 的加载顺序）
const DEBUG = false;
const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

const MSG = FreeDlMsg;
const { base64ToBytes } = FreeDlBase64;

const BATCH_SIZE = 5;
const SEGMENT_TIMEOUT_MS = 30000;
const SEGMENT_RETRIES = 3;
// 暂停/暂停期间靠它重置 SW 的空闲计时（Chrome 109+：offscreen 发出的消息会重置计时器）
const KEEPALIVE_INTERVAL_MS = 20000;

// 当前流：{ taskId, controller, paused, finished, resumeResolve, completed, total }
let currentStream = null;
let proxyBuffer = null; // { taskId, parts: Uint8Array[], size }
let keepaliveTimer = null;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message.action) {
        case MSG.startStreamDownload:
            return startStreamDownload(message, sendResponse);

        case MSG.cancelStreamDownload:
            // 只取消匹配的任务，避免误杀后来者
            if (message.taskId && currentStream && currentStream.taskId &&
                message.taskId !== currentStream.taskId) {
                sendResponse({ success: true, ignored: true });
                return true;
            }
            if (currentStream) {
                // 暂停中取消：先唤醒暂停等待，再 abort，循环才能走到失败分支
                currentStream.paused = false;
                const resume = currentStream.resumeResolve;
                currentStream.resumeResolve = null;
                if (resume) resume();
                currentStream.controller.abort();
            }
            sendResponse({ success: true });
            return true;

        case MSG.pauseStreamDownload:
            pauseStreamDownload(message, sendResponse);
            return true;

        case MSG.resumeStreamDownload:
            resumeStreamDownload(message, sendResponse);
            return true;

        case MSG.beginProxyTask:
            proxyBuffer = { taskId: message.taskId, parts: [], size: 0 };
            syncKeepalive();
            sendResponse({ success: true });
            return true;

        case MSG.appendProxyChunks:
            appendProxyChunks(message, sendResponse);
            return true;

        case MSG.finishProxyTask:
            return finishProxyTask(message, sendResponse);

        case MSG.abortProxyTask:
            if (proxyBuffer && proxyBuffer.taskId === message.taskId) proxyBuffer = null;
            syncKeepalive();
            sendResponse({ success: true });
            return true;

        case MSG.cleanupBlobUrls:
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
    if (currentStream) {
        sendResponse({ success: false, error: '已有下载在进行' });
        return true;
    }

    const controller = new AbortController();
    const state = {
        taskId: message.taskId || null,
        controller,
        paused: false,
        finished: false,
        resumeResolve: null,
        completed: 0,
        total: 0
    };
    currentStream = state;
    syncKeepalive();

    const respond = (payload) => {
        try {
            sendResponse(payload);
        } catch {}
    };

    downloadToBlob(message.segments, controller.signal, state.taskId, state)
        .then(result => {
            state.finished = true;
            respond({ success: true, result });
        })
        .catch(err => {
            state.finished = true;
            if (err.name !== 'AbortError') warn('Stream download failed:', err);
            respond({ success: false, error: err.message });
        })
        .finally(() => {
            if (currentStream === state) currentStream = null;
            syncKeepalive();
        });

    return true;
}

function pauseStreamDownload(message, sendResponse) {
    const state = currentStream;
    if (!state || (message.taskId && state.taskId !== message.taskId)) {
        sendResponse({ success: false, error: '没有进行中的任务' });
        return;
    }
    if (state.finished) {
        sendResponse({ success: false, error: '任务已结束' });
        return;
    }
    state.paused = true;
    sendResponse({
        success: true,
        paused: true,
        completed: state.completed || 0,
        total: state.total || 0
    });
}

function resumeStreamDownload(message, sendResponse) {
    const state = currentStream;
    if (!state || (message.taskId && state.taskId !== message.taskId)) {
        sendResponse({ success: false, error: '没有进行中的任务' });
        return;
    }
    if (state.finished) {
        sendResponse({ success: false, error: '任务已结束' });
        return;
    }
    if (!state.paused) {
        sendResponse({ success: false, error: '任务未暂停' });
        return;
    }
    state.paused = false;
    const resume = state.resumeResolve;
    state.resumeResolve = null;
    if (resume) resume();
    sendResponse({ success: true });
}

// 暂停在批次边界生效：正在飞的一批先跑完，不丢半批数据
async function waitIfPaused(state) {
    if (!state || !state.paused) return;
    await new Promise(resolve => {
        state.resumeResolve = resolve;
    });
    if (state.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
}

async function downloadToBlob(segments, abortSignal, taskId, state) {
    if (!Array.isArray(segments) || segments.length === 0) {
        throw new Error('没有可下载的分片');
    }

    // 兼容旧的纯 URL 数组
    const list = segments.map(s => (typeof s === 'string' ? { url: s } : s));
    state.total = list.length;

    log('Starting stream download:', list.length, 'segments');

    const parts = [];
    let totalBytes = 0;
    let completed = 0;
    let lastPct = -1;

    for (let i = 0; i < list.length; i += BATCH_SIZE) {
        if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
        await waitIfPaused(state);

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
                state.completed = completed;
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

    state.completed = list.length;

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
        key = await /** @type {any} */ (crypto.subtle).importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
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
    syncKeepalive();

    if (size === 0) {
        sendResponse({ success: false, error: '没有收到任何分片数据' });
        return true;
    }

    const blob = new Blob(parts, { type: 'video/mp4' });
    const blobUrl = URL.createObjectURL(blob);
    sendResponse({ success: true, blobUrl, size: blob.size });
    return true;
}

// ========== Keepalive ==========
// 暂停期间没有分片请求，SW 会在 30s 空闲后被回收；由 offscreen 定期发消息重置计时。
// 只在 offscreen 持有任务时运行，任务清空即停。
function sendKeepalive() {
    try {
        chrome.runtime.sendMessage({ action: MSG.keepalive }).catch(() => {});
    } catch {}
}

function syncKeepalive() {
    const needed = !!currentStream || !!proxyBuffer;
    if (needed && !keepaliveTimer) {
        keepaliveTimer = setInterval(sendKeepalive, KEEPALIVE_INTERVAL_MS);
        sendKeepalive();
    } else if (!needed && keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
    }
}

// ========== Helpers ==========
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function sendProgress(data) {
    try {
        chrome.runtime.sendMessage({
            action: MSG.streamDownloadProgress,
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
        taskId: currentStream && currentStream.taskId,
        error: event.error?.message || 'Unknown offscreen error'
    });
});

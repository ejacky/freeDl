// offscreen.js - Stream-based segment download in offscreen document
const DEBUG = false;
const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

let currentAbortController = null;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message.action) {
        case 'startStreamDownload':
            currentAbortController = new AbortController();
            handleStreamDownload(message, currentAbortController.signal)
                .then(result => sendResponse({ success: true, result }))
                .catch(err => {
                    warn('Stream download failed:', err);
                    sendResponse({ success: false, error: err.message });
                });
            return true;

        case 'cancelStreamDownload':
            if (currentAbortController) {
                currentAbortController.abort();
                currentAbortController = null;
            }
            sendResponse({ success: true });
            return true;

        case 'cleanupBlobUrls':
            handleCleanupBlobUrls(message.blobUrls);
            sendResponse({ success: true });
            return true;

        default:
            sendResponse({ success: false, error: 'Unknown action' });
            return false;
    }
});

// ========== Stream Download ==========
async function handleStreamDownload(options, abortSignal) {
    const { segments } = options;
    if (!Array.isArray(segments) || segments.length === 0) {
        throw new Error('No video segments provided');
    }

    log('Starting stream download:', segments.length, 'segments');
    return await downloadToBlob(segments, abortSignal);
}

async function downloadToBlob(segments, abortSignal) {
    const BATCH_SIZE = 5;
    const MAX_BLOB_CHUNK = 100 * 1024 * 1024; // 100MB
    const tempBlobs = [];
    let currentData = [];
    let currentSize = 0;
    let totalBytes = 0;
    let lastReportedPct = -1;

    for (let i = 0; i < segments.length; i += BATCH_SIZE) {
        if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');

        const batch = segments.slice(i, i + BATCH_SIZE);
        const promises = batch.map((url, idx) => downloadSegment(url, i + idx, abortSignal));
        const results = await Promise.allSettled(promises);

        for (let j = 0; j < results.length; j++) {
            const result = results[j];
            if (result.status !== 'fulfilled' || !result.value) continue;

            const blob = result.value;
            if (currentSize + blob.size < MAX_BLOB_CHUNK) {
                currentData.push(blob);
                currentSize += blob.size;
            } else {
                tempBlobs.push(new Blob(currentData, { type: 'video/mp4' }));
                currentData = [blob];
                currentSize = blob.size;
            }
            totalBytes += blob.size;

            const pct = Math.min(100, Math.round((i + j + 1) / segments.length * 100));
            if (pct !== lastReportedPct && pct % 10 === 0) {
                lastReportedPct = pct;
                sendProgress({
                    type: 'progress',
                    percentage: pct,
                    current: i + j + 1,
                    total: segments.length,
                    message: `下载中... ${pct}% (${i + j + 1}/${segments.length})`
                });
            }
        }
    }

    if (currentData.length > 0) {
        tempBlobs.push(new Blob(currentData, { type: 'video/mp4' }));
    }

    const blobUrls = tempBlobs.map(b => URL.createObjectURL(b));
    const finalBlob = new Blob(tempBlobs, { type: 'video/mp4' });
    const finalBlobUrl = URL.createObjectURL(finalBlob);

    sendProgress({
        type: 'downloadComplete',
        totalSegments: segments.length,
        totalSize: totalBytes,
        blobUrls,
        finalBlobUrl
    });

    return {
        success: true,
        totalSize: totalBytes,
        blobUrls,
        finalBlobUrl,
        filename: 'streamed_video.mp4'
    };
}

async function downloadSegment(url, index, abortSignal, retries = 3) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        if (abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 30000);

            // 外部取消信号也触发 fetch abort
            const onExternalAbort = () => controller.abort();
            abortSignal?.addEventListener('abort', onExternalAbort, { once: true });

            const response = await fetch(url, { signal: controller.signal });
            clearTimeout(timeoutId);
            abortSignal?.removeEventListener('abort', onExternalAbort);

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const blob = await response.blob();
            if (blob.size === 0) throw new Error('Empty segment');
            return blob;
        } catch (e) {
            if (e.name === 'AbortError') throw e; // 外部取消，直接抛出，不重试
            if (attempt === retries) {
                warn(`Segment ${index + 1} failed after ${retries} attempts:`, e.message);
                return null;
            }
            await new Promise(r => setTimeout(r, 2000 * attempt));
        }
    }
    return null;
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
    sendProgress({ type: 'error', error: event.error?.message || 'Unknown offscreen error' });
});

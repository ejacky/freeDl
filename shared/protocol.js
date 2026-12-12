// 消息协议：所有 action 常量的唯一来源
// 按方向分组；每条注明「谁发 / 谁收 / 响应形状」
(function (global) {
    'use strict';

    const MSG = {
        // ---- popup → Service Worker ----
        getAllDetectedUrls: 'getAllDetectedUrls',   // { success, tabs: [{ tabId, closed, entries, activity, debug }], orphans }
        deleteDetectedUrl: 'deleteDetectedUrl',     // { mediaKey?, targetUrl? } → { success }
        downloadM3U8: 'downloadM3U8',               // { m3u8Url, videoName, tabId } → { success, taskId?, alreadyQueued?, error? }
        checkDownloadStatus: 'checkDownloadStatus', // → { isDownloading, queue }
        cancelDownload: 'cancelDownload',           // { taskId } → { success, error? }
        pauseDownload: 'pauseDownload',             // { taskId } → { success, error? }
        resumeDownload: 'resumeDownload',           // { taskId } → { success, error? }
        clearHistory: 'clearHistory',               // → { success }（必须由 SW 清，否则它的内存缓存会把旧记录写回来）

        // ---- Service Worker → offscreen ----
        startStreamDownload: 'startStreamDownload', // { taskId, segments: [{ url, keyBase64?, ivHex? }], filename } → { success, result|error }
        cancelStreamDownload: 'cancelStreamDownload',
        pauseStreamDownload: 'pauseStreamDownload',   // { taskId } → { success, paused?, completed?, total?, error? }
        resumeStreamDownload: 'resumeStreamDownload', // { taskId } → { success, error? }
        beginProxyTask: 'beginProxyTask',
        appendProxyChunks: 'appendProxyChunks',     // { taskId, chunks: [{ base64, keyBase64?, ivHex? }] }
        finishProxyTask: 'finishProxyTask',
        abortProxyTask: 'abortProxyTask',
        cleanupBlobUrls: 'cleanupBlobUrls',

        // ---- offscreen → Service Worker（广播）----
        streamDownloadProgress: 'streamDownloadProgress', // { data: { type, taskId, percentage, … } }
        keepalive: 'keepalive',                           // 无载荷；暂停期间重置 SW 空闲计时

        // ---- Service Worker → content script（页面上下文）----
        fetchM3U8: 'fetchM3U8',     // { url } → { success, text|error }
        fetchSegment: 'fetchSegment' // { url } → { success, base64|error }
    };

    global.FreeDlMsg = MSG;
})(globalThis);

if (typeof module === 'object' && module.exports) module.exports = globalThis.FreeDlMsg;

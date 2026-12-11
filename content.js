// content.js - 内容脚本：在页面上下文里代取播放列表与分片（带页面的 cookie / Referer）
// 依赖 shared/protocol.js、shared/base64.js（见 manifest.json 的 content_scripts.js 顺序）
(function () {
    'use strict';

    const DEBUG = false;
    const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
    const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

    const MSG = FreeDlMsg;
    const { bytesToBase64 } = FreeDlBase64;

    const REQUEST_TIMEOUT_MS = 30000;
    const EXTM3U_RE = /^\s*#EXTM3U/;

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message.action === MSG.fetchM3U8) {
            fetchPlaylist(message.url)
                .then(text => sendResponse({ success: true, text }))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;
        }
        if (message.action === MSG.fetchSegment) {
            fetchSegment(message.url)
                .then(base64 => sendResponse({ success: true, base64 }))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;
        }
    });

    async function withTimeout(fn) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            return await fn(controller.signal);
        } catch (e) {
            if (e.name === 'AbortError') throw new Error('请求超时');
            throw e;
        } finally {
            clearTimeout(timer);
        }
    }

    async function fetchOk(url, signal) {
        const response = await fetch(url, { credentials: 'include', signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response;
    }

    function fetchPlaylist(url) {
        return withTimeout(async signal => {
            const response = await fetchOk(url, signal);
            const text = await response.text();
            if (!EXTM3U_RE.test(text)) throw new Error('返回内容不是 m3u8');
            return text;
        });
    }

    function fetchSegment(url) {
        return withTimeout(async signal => {
            const response = await fetchOk(url, signal);
            const buffer = await response.arrayBuffer();
            if (buffer.byteLength === 0) throw new Error('空分片');
            return bytesToBase64(new Uint8Array(buffer));
        });
    }

    log('content.js loaded');
})();

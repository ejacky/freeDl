// content.js - 内容脚本：在页面上下文里代取播放列表与分片（带页面的 cookie / Referer）
const DEBUG = false;
const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

(function () {
    'use strict';

    const REQUEST_TIMEOUT_MS = 30000;
    const EXTM3U_RE = /^\s*#EXTM3U/;
    const MAX_THUMBS = 4;
    const THUMB_WIDTH = 160;
    const THUMB_QUALITY = 0.7;

    let thumbCanvas = null;

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message.action === 'fetchM3U8') {
            fetchPlaylist(message.url)
                .then(text => sendResponse({ success: true, text }))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;
        }
        if (message.action === 'fetchSegment') {
            fetchSegment(message.url)
                .then(base64 => sendResponse({ success: true, base64 }))
                .catch(err => sendResponse({ success: false, error: err.message }));
            return true;
        }
        if (message.action === 'getVideoThumbs') {
            try {
                sendResponse({ v: 1, success: true, thumbs: collectVideoThumbs() });
            } catch (e) {
                sendResponse({ v: 1, success: false, error: e.message, thumbs: [] });
            }
            return true;
        }
    });

    // 只读当前帧：不 seek、不改 currentTime / paused / src
    function collectVideoThumbs() {
        const videos = [...document.querySelectorAll('video')].slice(0, MAX_THUMBS);
        const thumbs = [];

        for (const video of videos) {
            const duration = Number(video.duration);
            if (!Number.isFinite(duration) || duration <= 0) continue;

            const rect = video.getBoundingClientRect();
            const base = {
                duration,
                w: video.videoWidth || 0,
                h: video.videoHeight || 0,
                paused: !!video.paused,
                readyState: video.readyState || 0,
                area: Math.max(0, rect.width * rect.height)
            };

            const frame = grabFrame(video);
            if (frame) {
                thumbs.push({ ...base, dataUrl: frame });
                continue;
            }

            const poster = safePosterUrl(video.poster);
            if (poster) thumbs.push({ ...base, posterUrl: poster });
        }

        return thumbs;
    }

    // 跨域 <video> 会污染 canvas，toDataURL 抛 SecurityError —— 逐个 video 兜住
    function grabFrame(video) {
        try {
            if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;

            const width = THUMB_WIDTH;
            const height = Math.max(1, Math.round(width * video.videoHeight / video.videoWidth));

            if (!thumbCanvas) thumbCanvas = document.createElement('canvas');
            thumbCanvas.width = width;
            thumbCanvas.height = height;

            const ctx = thumbCanvas.getContext('2d');
            if (!ctx) return null;

            ctx.drawImage(video, 0, 0, width, height);
            return thumbCanvas.toDataURL('image/jpeg', THUMB_QUALITY);
        } catch {
            return null;
        }
    }

    // 弹窗是 chrome-extension:// 源：只接受能安全加载的封面图
    function safePosterUrl(value) {
        if (!value || typeof value !== 'string') return null;
        if (/^data:image\//i.test(value)) return value;
        try {
            const url = new URL(value, document.baseURI);
            return url.protocol === 'https:' ? url.href : null;
        } catch {
            return null;
        }
    }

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

    // 二进制跨上下文只能走文本：base64 约 +33%，远低于数字数组的 +357%
    function bytesToBase64(bytes) {
        const CHUNK = 0x8000;
        let binary = '';
        for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
        }
        return btoa(binary);
    }

    log('content.js loaded');
})();

// content.js - 内容脚本：在页面上下文里代取播放列表与分片（带页面 Referer；cookie 按 CORS 情况自适应）
// 依赖 shared/protocol.js、shared/base64.js（见 manifest.json 的 content_scripts.js 顺序）
(function () {
    'use strict';

    const DEBUG = false;
    const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};

    const MSG = FreeDlMsg;
    const { bytesToBase64 } = FreeDlBase64;

    const REQUEST_TIMEOUT_MS = 30000;
    const EXTM3U_RE = /^\s*#EXTM3U/;

    // 每个源第一次成功的凭据模式：长视频有几百个分片，别每次都先撞一次 CORS
    /** @type {Map<string, RequestCredentials>} */
    const preferredCredentials = new Map();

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

    function originOf(url) {
        try {
            return new URL(url).origin;
        } catch {
            return '';
        }
    }

    function credentialLabel(credentials) {
        return credentials === 'include' ? '带 cookie' : '不带 cookie';
    }

    // 同源请求的 cookie 只对同源有意义，不重试。
    // 跨域优先沿用上次成功的模式；否则先按原行为带 cookie，失败再退到浏览器默认
    // （跨域不带 cookie）。很多 CDN 只回 Access-Control-Allow-Origin、不回
    // Access-Control-Allow-Credentials，带凭据的跨域请求会被浏览器按 CORS 拒绝
    // （表现为 Failed to fetch）——这条降级路径就是为它们准备的。
    /** @returns {RequestCredentials[]} */
    function credentialModesFor(url) {
        const origin = originOf(url);
        if (origin && origin === location.origin) return ['include'];

        const preferred = preferredCredentials.get(origin);
        const modes = /** @type {RequestCredentials[]} */ (['include', 'same-origin']);
        if (!preferred) return modes;
        return [preferred, ...modes.filter(mode => mode !== preferred)];
    }

    async function fetchAttempt(url, credentials) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            return await fetch(url, { credentials, signal: controller.signal });
        } finally {
            clearTimeout(timer);
        }
    }

    // 依次尝试各凭据模式；HTTP 错误、CORS/网络错误与内容校验失败都会换下一种模式
    /**
     * @param {string} url
     * @param {(response: Response) => Promise<any>} consume
     */
    async function fetchWithCredentialFallback(url, consume) {
        const errors = [];

        for (const credentials of credentialModesFor(url)) {
            try {
                const response = await fetchAttempt(url, credentials);
                if (!response.ok) {
                    errors.push(`${credentialLabel(credentials)}=HTTP ${response.status}`);
                    continue;
                }

                const result = await consume(response);
                const origin = originOf(url);
                if (origin) preferredCredentials.set(origin, credentials);
                return result;
            } catch (e) {
                // 超时不是凭据问题，换模式只会把等待翻倍
                if (e.name === 'AbortError') throw new Error('请求超时');
                errors.push(`${credentialLabel(credentials)}=${e.message}`);
            }
        }

        throw new Error(`请求失败：${errors.join('；')}`);
    }

    function fetchPlaylist(url) {
        return fetchWithCredentialFallback(url, async (response) => {
            const text = await response.text();
            if (!EXTM3U_RE.test(text)) throw new Error('返回内容不是 m3u8');
            return text;
        });
    }

    function fetchSegment(url) {
        return fetchWithCredentialFallback(url, async (response) => {
            const buffer = await response.arrayBuffer();
            if (buffer.byteLength === 0) throw new Error('空分片');
            return bytesToBase64(new Uint8Array(buffer));
        });
    }

    log('content.js loaded');
})();

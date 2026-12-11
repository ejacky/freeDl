// URL 相关：播放列表/分片的相对地址解析、来源归一化、分辨率提取
(function (global) {
    'use strict';

    const RESOLUTION_RE = /(\d{2,4})x(\d{2,4})/;

    // 交给 WHATWG 解析器：协议相对、大写 scheme、../ 归一化都由它负责
    function resolveUrl(url, baseUrl) {
        if (!url || typeof url !== 'string') return null;
        try {
            return new URL(url.trim(), baseUrl).href;
        } catch {
            return null;
        }
    }

    function normalizeOrigin(value) {
        if (!value) return '';
        try {
            return new URL(value).origin;
        } catch {
            return '';
        }
    }

    // 路径里带 1280x720 这类分辨率
    function resolutionOf(url) {
        try {
            const m = new URL(url).pathname.match(RESOLUTION_RE);
            return m ? Number(m[1]) * Number(m[2]) : 0;
        } catch {
            return 0;
        }
    }

    function resolutionLabel(url) {
        try {
            const m = new URL(url).pathname.match(RESOLUTION_RE);
            return m ? `${m[1]}×${m[2]}` : '';
        } catch {
            return '';
        }
    }

    global.FreeDlUrl = { RESOLUTION_RE, resolveUrl, normalizeOrigin, resolutionOf, resolutionLabel };
})(globalThis);

if (typeof module === 'object' && module.exports) module.exports = globalThis.FreeDlUrl;

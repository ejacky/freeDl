// media-key.js - 从 URL 里认「同一个视频」（Service Worker 与 popup 共用）
// SW: importScripts('media-key.js')；popup: <script src="media-key.js">
(function (global) {
    'use strict';

    const ID_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
    const RESOLUTION_SEGMENT_RE = /^\d{2,4}x\d{2,4}$/i;

    // 路径里像视频 ID 的段：够长、url-safe、数字够多，且不是 1280x720 这种分辨率
    function looksLikeIdSegment(seg) {
        if (!seg || seg.length < 8) return false;
        if (!ID_SEGMENT_RE.test(seg)) return false;
        if (RESOLUTION_SEGMENT_RE.test(seg)) return false;
        return (seg.match(/\d/g) || []).length >= 4;
    }

    // 取路径里最后一个「像 ID」的段（末段是文件名，不参与）
    // 播放列表与它的分片往往路径不同，但这个 ID 段是共有的，用来关联「同一个视频」
    function idToken(url) {
        let segs;
        try {
            segs = new URL(url).pathname.split('/').filter(Boolean);
        } catch {
            return null;
        }
        for (let i = segs.length - 2; i >= 0; i--) {
            if (looksLikeIdSegment(segs[i])) return segs[i];
        }
        return null;
    }

    // 分组键：截到 ID 段为止；没有 ID 时退化为整条 URL（即不分组）
    function mediaKeyFor(url) {
        let u;
        try {
            u = new URL(url);
        } catch {
            return url;
        }
        const segs = u.pathname.split('/').filter(Boolean);
        let idx = -1;
        for (let i = 0; i < segs.length - 1; i++) {
            if (looksLikeIdSegment(segs[i])) idx = i;
        }
        if (idx < 0) return u.origin + u.pathname;
        return `${u.origin}/${segs.slice(0, idx + 1).join('/')}/`;
    }

    function normalizeVideoUrl(url) {
        try {
            const u = new URL(url);
            return `${u.origin}${u.pathname}`;
        } catch {
            return url;
        }
    }

    // 下载历史的键：同一个视频的不同码率 / master / 换 token 都应命中同一条记录。
    // 没有 ID 且 URL 带 query 时不匹配（query 往往就是身份，宁可漏报也不要误标「已下载」）
    function historyKeyFor(url) {
        if (!url) return null;
        if (idToken(url)) return mediaKeyFor(url);
        let u;
        try {
            u = new URL(url);
        } catch {
            return null;
        }
        if (u.search || u.hash) return null;
        return `${u.origin}${u.pathname}`;
    }

    global.FreeDlMedia = { looksLikeIdSegment, idToken, mediaKeyFor, normalizeVideoUrl, historyKeyFor };
})(typeof globalThis !== 'undefined' ? globalThis : self);

if (typeof module === 'object' && module.exports) module.exports = globalThis.FreeDlMedia;

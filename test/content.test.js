'use strict';

// content.js 的页面代理通道：用 vm + 假 chrome / 假 fetch 驱动消息处理器。
// 覆盖的真实故障：CDN 只回 Access-Control-Allow-Origin、不回 Allow-Credentials 时，
// 带凭据的跨域 fetch 会被浏览器按 CORS 拒绝（Failed to fetch）；应当自动降级成不带 cookie。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PAGE_ORIGIN = 'https://missav.ai';
const CDN = 'https://c.surrit.com/111f0df8-d6ea-4bee-920d-0a14c09b369d';

const MEDIA = ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXTINF:4.0,', 'video0.jpeg'].join('\n');

function textResponse(body) {
    return { ok: true, status: 200, text: async () => body };
}

function bytesResponse(bytes) {
    const copy = new Uint8Array(bytes);
    return { ok: true, status: 200, arrayBuffer: async () => copy.buffer };
}

function httpError(status) {
    return { ok: false, status, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
}

// 浏览器在 CORS 拒绝时抛的 TypeError（拿不到 response）
function failedToFetch() {
    return Object.assign(new TypeError('Failed to fetch'), { name: 'TypeError' });
}

function abortError() {
    return Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

function createHarness({ pageOrigin = PAGE_ORIGIN, fetchImpl } = {}) {
    const listeners = [];
    const calls = [];

    const sandbox = {
        chrome: { runtime: { onMessage: { addListener: (fn) => listeners.push(fn) } } },
        location: { origin: pageOrigin },
        URL,
        AbortController,
        setTimeout,
        clearTimeout,
        Uint8Array,
        console,
        fetch: async (url, init = {}) => {
            calls.push({ url, credentials: init.credentials });
            return fetchImpl(url, init);
        },
        atob,
        btoa
    };

    vm.createContext(sandbox);
    for (const rel of ['shared/protocol.js', 'shared/base64.js', 'content.js']) {
        vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox, { filename: rel });
    }

    // 与 content.js 的监听器契约一致：返回 true 表示会异步 sendResponse
    function send(message) {
        return new Promise((resolve, reject) => {
            const kept = listeners[0](message, {}, resolve);
            if (kept !== true) reject(new Error('消息监听器应当返回 true'));
        });
    }

    return { calls, send };
}

test('跨域：带 cookie 被 CORS 拒绝时降级为不带 cookie 并成功', async () => {
    const h = createHarness({
        fetchImpl: (url, init) => {
            if (init.credentials === 'include') throw failedToFetch();
            return textResponse(MEDIA);
        }
    });

    const res = await h.send({ action: 'fetchM3U8', url: `${CDN}/playlist.m3u8` });

    assert.equal(res.success, true);
    assert.match(res.text, /#EXTM3U/);
    assert.deepEqual(h.calls.map((c) => c.credentials), ['include', 'same-origin']);
});

test('跨域：带 cookie 直接成功时不重试（需要 cookie 的源保持原行为）', async () => {
    const h = createHarness({ fetchImpl: () => textResponse(MEDIA) });

    const res = await h.send({ action: 'fetchM3U8', url: `${CDN}/playlist.m3u8` });

    assert.equal(res.success, true);
    assert.deepEqual(h.calls.map((c) => c.credentials), ['include']);
});

test('同源：只用带 cookie 请求，不降级', async () => {
    const h = createHarness({ fetchImpl: () => textResponse(MEDIA) });

    const res = await h.send({ action: 'fetchM3U8', url: `${PAGE_ORIGIN}/hls/video.m3u8` });

    assert.equal(res.success, true);
    assert.deepEqual(h.calls.map((c) => c.credentials), ['include']);
});

test('跨域：带 cookie 返回 HTTP 403 时降级后成功', async () => {
    const h = createHarness({
        fetchImpl: (url, init) => (init.credentials === 'include' ? httpError(403) : textResponse(MEDIA))
    });

    const res = await h.send({ action: 'fetchM3U8', url: `${CDN}/playlist.m3u8` });

    assert.equal(res.success, true);
    assert.deepEqual(h.calls.map((c) => c.credentials), ['include', 'same-origin']);
});

test('跨域：200 但不是 m3u8（WAF 挑战页）时换模式重试', async () => {
    const h = createHarness({
        fetchImpl: (url, init) => (init.credentials === 'include' ? textResponse('<html>blocked</html>') : textResponse(MEDIA))
    });

    const res = await h.send({ action: 'fetchM3U8', url: `${CDN}/playlist.m3u8` });

    assert.equal(res.success, true);
    assert.equal(h.calls.length, 2);
});

test('两种凭据模式都失败：错误里保留两种模式的原因', async () => {
    const h = createHarness({ fetchImpl: () => { throw failedToFetch(); } });

    const res = await h.send({ action: 'fetchM3U8', url: `${CDN}/playlist.m3u8` });

    assert.equal(res.success, false);
    assert.match(res.error, /^请求失败：/);
    assert.match(res.error, /带 cookie=Failed to fetch/);
    assert.match(res.error, /不带 cookie=Failed to fetch/);
    assert.equal(h.calls.length, 2);
});

test('超时：不降级重试，直接报请求超时', async () => {
    const h = createHarness({ fetchImpl: () => { throw abortError(); } });

    const res = await h.send({ action: 'fetchM3U8', url: `${CDN}/playlist.m3u8` });

    assert.equal(res.success, false);
    assert.equal(res.error, '请求超时');
    assert.equal(h.calls.length, 1);
});

test('分片：跨域降级成功后返回 base64', async () => {
    const bytes = new Uint8Array([0x47, 0x40, 0x11, 0x10, 0xff]);
    const h = createHarness({
        fetchImpl: (url, init) => {
            if (init.credentials === 'include') throw failedToFetch();
            return bytesResponse(bytes);
        }
    });

    const res = await h.send({ action: 'fetchSegment', url: `${CDN}/720p/video0.jpeg` });

    assert.equal(res.success, true);
    assert.equal(res.base64, Buffer.from(bytes).toString('base64'));
    assert.deepEqual(h.calls.map((c) => c.credentials), ['include', 'same-origin']);
});

test('分片：空内容视为失败并换模式重试', async () => {
    const h = createHarness({ fetchImpl: () => bytesResponse(new Uint8Array(0)) });

    const res = await h.send({ action: 'fetchSegment', url: `${CDN}/720p/video0.jpeg` });

    assert.equal(res.success, false);
    assert.match(res.error, /空分片/);
    assert.equal(h.calls.length, 2);
});

test('成功后记住该源可用的凭据模式，后续分片不再先试错', async () => {
    const h = createHarness({
        fetchImpl: (url, init) => {
            if (init.credentials === 'include') throw failedToFetch();
            return textResponse(MEDIA);
        }
    });

    const first = await h.send({ action: 'fetchM3U8', url: `${CDN}/playlist.m3u8` });
    assert.equal(first.success, true);
    assert.equal(h.calls.length, 2);

    const second = await h.send({ action: 'fetchM3U8', url: `${CDN}/720p/video.m3u8` });
    assert.equal(second.success, true);
    assert.equal(h.calls.length, 3, '第二次应直接使用上次成功的模式');
    assert.equal(h.calls[2].credentials, 'same-origin');
});

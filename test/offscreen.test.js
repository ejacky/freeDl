'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function loadOffscreen(options = {}) {
    const listeners = [];
    const messages = [];
    const intervals = [];
    let nextIntervalId = 1;

    const sandbox = {
        chrome: {
            runtime: {
                id: 'test-ext',
                onMessage: { addListener: (fn) => listeners.push(fn) },
                sendMessage: async (msg) => {
                    messages.push(msg);
                    return {};
                }
            }
        },
        console,
        URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
        Blob,
        setTimeout,
        clearTimeout,
        setInterval: (fn, ms) => {
            const handle = { id: nextIntervalId++, fn, ms };
            intervals.push(handle);
            return handle;
        },
        clearInterval: (handle) => {
            const i = intervals.indexOf(handle);
            if (i >= 0) intervals.splice(i, 1);
        },
        AbortController,
        DOMException,
        atob,
        btoa,
        crypto: require('node:crypto').webcrypto,
        window: { addEventListener: () => {} },
        fetch: options.fetch || (async () => { throw new Error('fetch not stubbed'); })
    };
    vm.createContext(sandbox);

    // 按 offscreen.html 的脚本顺序加载（含 shared/*），再追加测试钩子
    const html = fs.readFileSync(path.join(ROOT, 'offscreen.html'), 'utf8');
    const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    for (const rel of scripts) {
        vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox, { filename: rel });
    }
    vm.runInContext(';globalThis.__off = { decryptBytes, hexToBytes };', sandbox, { filename: 'test-hook.js' });

    assert.equal(listeners.length, 1, 'offscreen 应注册一个消息监听器');

    // 调用监听器并把 sendResponse 收成一个 Promise（部分 action 是异步响应的）
    function invoke(message) {
        return new Promise((resolve) => {
            const returned = listeners[0](message, { id: 'test-ext' }, resolve);
            assert.equal(returned, true, `${message.action} 应返回 true`);
        });
    }

    return { listener: listeners[0], api: sandbox.__off, messages, intervals, invoke };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const M3U8_SEGMENTS = Array.from({ length: 10 }, (_, i) => ({ url: `seg${i}.ts` }));

function segmentResponse() {
    return {
        ok: true,
        status: 200,
        blob: async () => new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp2t' })
    };
}

test('offscreen 不回应不属于它的消息（否则会抢答 SW 的响应）', () => {
    const { listener } = loadOffscreen();

    for (const action of [
        'getAllDetectedUrls',
        'downloadM3U8',
        'checkDownloadStatus',
        'cancelDownload',
        'deleteDetectedUrl',
        'clearOtherSources'
    ]) {
        let replied = 'NOT_CALLED';
        const returned = listener({ action }, { id: 'test-ext' }, (payload) => { replied = payload; });
        assert.equal(returned, false, `${action} 应返回 false`);
        assert.equal(replied, 'NOT_CALLED', `${action} 不应有响应`);
    }
});

test('offscreen 仍然正常处理自己的消息', () => {
    const { listener } = loadOffscreen();

    let replied = null;
    let returned = listener({ action: 'beginProxyTask', taskId: 't1' }, { id: 'test-ext' }, (p) => { replied = p; });
    assert.equal(returned, true);
    assert.deepEqual(replied, { success: true });

    replied = null;
    returned = listener({ action: 'cancelStreamDownload' }, { id: 'test-ext' }, (p) => { replied = p; });
    assert.equal(returned, true);
    assert.deepEqual(replied, { success: true });

    replied = null;
    returned = listener({ action: 'cleanupBlobUrls', blobUrls: [] }, { id: 'test-ext' }, (p) => { replied = p; });
    assert.equal(returned, true);
    assert.deepEqual(replied, { success: true });
});

test('暂停：停在批次边界，start 不响应；继续后完成并返回 blobUrl', async () => {
    let releaseBatch;
    const batchGate = new Promise((resolve) => { releaseBatch = resolve; });
    let fetchCalls = 0;

    const h = loadOffscreen({
        fetch: async () => {
            fetchCalls++;
            await batchGate;
            return segmentResponse();
        }
    });

    let startSettled = false;
    const startPromise = h.invoke({
        action: 'startStreamDownload',
        taskId: 't1',
        segments: M3U8_SEGMENTS
    }).then((res) => {
        startSettled = true;
        return res;
    });

    // 等第一批的 5 个 fetch 都发出去，再暂停（模拟「批次进行中点暂停」）
    for (let i = 0; i < 50 && fetchCalls < 5; i++) await sleep(5);
    assert.equal(fetchCalls, 5);

    const paused = await h.invoke({ action: 'pauseStreamDownload', taskId: 't1' });
    assert.equal(paused.success, true);
    assert.equal(paused.completed, 0);
    assert.equal(paused.total, 10);

    // 未继续时再 pause 仍成功；resume 之前 start 不能结束
    releaseBatch();
    await sleep(20);
    assert.equal(startSettled, false, '暂停期间 start 请求不应结束');

    const resumed = await h.invoke({ action: 'resumeStreamDownload', taskId: 't1' });
    assert.equal(resumed.success, true);

    const result = await startPromise;
    assert.equal(result.success, true);
    assert.equal(result.result.finalBlobUrl, 'blob:x');
    assert.equal(result.result.totalSize, 40);
});

test('暂停中取消：start 以失败返回，状态清空', async () => {
    let releaseBatch;
    const batchGate = new Promise((resolve) => { releaseBatch = resolve; });
    let fetchCalls = 0;

    const h = loadOffscreen({
        fetch: async () => {
            fetchCalls++;
            await batchGate;
            return segmentResponse();
        }
    });

    const startPromise = h.invoke({
        action: 'startStreamDownload',
        taskId: 't2',
        segments: M3U8_SEGMENTS
    });

    for (let i = 0; i < 50 && fetchCalls < 5; i++) await sleep(5);

    await h.invoke({ action: 'pauseStreamDownload', taskId: 't2' });
    releaseBatch();
    await sleep(20);

    const cancelled = await h.invoke({ action: 'cancelStreamDownload', taskId: 't2' });
    assert.equal(cancelled.success, true);

    const result = await startPromise;
    assert.equal(result.success, false);

    const afterPause = await h.invoke({ action: 'pauseStreamDownload', taskId: 't2' });
    assert.equal(afterPause.success, false);
    assert.match(afterPause.error, /任务/);
});

test('任务结束后不能暂停；keepalive 在任务期间发出并在结束后停止', async () => {
    const h = loadOffscreen({ fetch: async () => segmentResponse() });

    const result = await h.invoke({
        action: 'startStreamDownload',
        taskId: 't3',
        segments: [{ url: 'seg0.ts' }]
    });
    assert.equal(result.success, true);
    await sleep(5);

    // 任务开始即发一次 keepalive，结束后 interval 清空
    const keepalives = h.messages.filter((m) => m.action === 'keepalive');
    assert.ok(keepalives.length >= 1, '任务期间应发 keepalive');
    assert.equal(h.intervals.length, 0, '任务结束后不应留下 keepalive 定时器');

    const paused = await h.invoke({ action: 'pauseStreamDownload', taskId: 't3' });
    assert.equal(paused.success, false);
    assert.match(paused.error, /任务/);
});

test('keepalive 定时器：在任务期间按周期补发', async () => {
    let releaseBatch;
    const batchGate = new Promise((resolve) => { releaseBatch = resolve; });
    const h = loadOffscreen({
        fetch: async () => {
            await batchGate;
            return segmentResponse();
        }
    });

    const startPromise = h.invoke({
        action: 'startStreamDownload',
        taskId: 't4',
        segments: M3U8_SEGMENTS
    });
    await sleep(10);

    assert.equal(h.intervals.length, 1, '任务期间应有一个 keepalive 定时器');
    const before = h.messages.filter((m) => m.action === 'keepalive').length;
    h.intervals[0].fn();
    await sleep(5);
    const after = h.messages.filter((m) => m.action === 'keepalive').length;
    assert.equal(after, before + 1);

    releaseBatch();
    await startPromise;
    await sleep(5);
    assert.equal(h.intervals.length, 0);
});

test('AES-128 解密：与 Node webcrypto 的加密结果互通', async () => {
    const { api } = loadOffscreen();
    const nodeCrypto = require('node:crypto');

    const key = nodeCrypto.randomBytes(16);
    const iv = nodeCrypto.randomBytes(16);
    const plain = Buffer.from('hello-hls-segment-payload-'.repeat(4));

    const cipher = nodeCrypto.createCipheriv('aes-128-cbc', key, iv);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);

    const decrypted = await api.decryptBytes(
        new Uint8Array(encrypted),
        key.toString('base64'),
        iv.toString('hex')
    );

    assert.deepEqual(Buffer.from(decrypted), plain);
});

test('AES-128 解密：密钥长度不对要明确报错', async () => {
    const { api } = loadOffscreen();
    await assert.rejects(
        () => api.decryptBytes(new Uint8Array(16), Buffer.from('short').toString('base64'), '00'.repeat(16)),
        /密钥长度异常/
    );
});

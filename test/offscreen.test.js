'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function loadOffscreen() {
    const listeners = [];
    const sandbox = {
        chrome: {
            runtime: {
                id: 'test-ext',
                onMessage: { addListener: (fn) => listeners.push(fn) },
                sendMessage: async () => ({})
            }
        },
        console,
        URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
        Blob,
        setTimeout,
        clearTimeout,
        AbortController,
        DOMException,
        atob,
        btoa,
        crypto: require('node:crypto').webcrypto,
        window: { addEventListener: () => {} }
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
    return { listener: listeners[0], api: sandbox.__off };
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
});;

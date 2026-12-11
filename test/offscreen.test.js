'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function loadOffscreen() {
    const src = fs.readFileSync(path.join(ROOT, 'offscreen.js'), 'utf8');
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
        window: { addEventListener: () => {} }
    };
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox, { filename: 'offscreen.js' });

    assert.equal(listeners.length, 1, 'offscreen 应注册一个消息监听器');
    return listeners[0];
}

test('offscreen 不回应不属于它的消息（否则会抢答 SW 的响应）', () => {
    const listener = loadOffscreen();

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
    const listener = loadOffscreen();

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

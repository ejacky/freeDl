// test/harness.js — 在 Node 里用 stub 载入 background.js，驱动下载状态机
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

// 从入口文件的 importScripts(...) 抽取共享模块路径与顺序
function importScriptsOf(source) {
    const out = [];
    for (const call of source.matchAll(/importScripts\(([\s\S]*?)\)/g)) {
        for (const p of call[1].matchAll(/['"]([^'"]+)['"]/g)) out.push(p[1]);
    }
    return out;
}

function makeEvent() {
    const listeners = [];
    return {
        addListener: (fn) => listeners.push(fn),
        removeListener: (fn) => {
            const i = listeners.indexOf(fn);
            if (i >= 0) listeners.splice(i, 1);
        },
        hasListener: (fn) => listeners.includes(fn),
        _emit: (...args) => listeners.slice().map((fn) => fn(...args))
    };
}

// SW 里没有 URL.createObjectURL —— 用去掉静态方法的 shim，任何误用都会直接 TypeError
function URLWithoutBlob(input, base) {
    return new URL(input, base);
}
URLWithoutBlob.prototype = URL.prototype;

function createHarness(options = {}) {
    const storageData = {};
    const localData = {};

    function makeArea(store) {
        return {
            async get(keys) {
                if (typeof keys === 'string') return { [keys]: store[keys] };
                const out = {};
                for (const key of keys || Object.keys(store)) out[key] = store[key];
                return out;
            },
            async set(obj) {
                Object.assign(store, obj);
            },
            async remove(key) {
                delete store[key];
            }
        };
    }

    const storage = {
        session: makeArea(storageData),
        local: makeArea(localData)
    };

    // 允许测试预置存储（例如模拟 SW 被回收前残留的队列）
    Object.assign(storageData, options.sessionData || {});
    Object.assign(localData, options.localData || {});

    const downloadsEvent = makeEvent();
    const downloads = {
        calls: [],
        nextId: 1,
        behavior: 'complete', // 'complete' | 'interrupted'
        download: async (opts) => {
            downloads.calls.push(opts);
            return downloads.nextId++;
        },
        search: async ({ id }) => [{ id, state: downloads.behavior }],
        onChanged: downloadsEvent
    };

    const action = {
        badges: [],
        setIcon: async () => {},
        setBadgeText: async (opts) => { action.badges.push(opts); },
        setBadgeBackgroundColor: async () => {}
    };

    const runtimeEvent = makeEvent();
    const tabEvent = makeEvent();
    const suspendEvent = makeEvent();
    const connectEvent = makeEvent();

    const offscreen = {
        mode: 'ok', // 'ok' | 'fail' | 'hang'
        calls: [],
        messages: [],
        proxy: null,
        pending: null,
        async handle(msg) {
            offscreen.calls.push(msg.action);
            offscreen.messages.push(msg);
            switch (msg.action) {
                case 'startStreamDownload':
                    if (offscreen.mode === 'fail') return { success: false, error: '分片 2/3 下载失败：HTTP 403' };
                    if (offscreen.mode === 'hang' || offscreen.mode === 'pausable') {
                        return new Promise((resolve) => { offscreen.pending = resolve; });
                    }
                    emitMessage({
                        action: 'streamDownloadProgress',
                        data: { type: 'progress', taskId: msg.taskId, percentage: 50, message: '下载中... 50%' }
                    });
                    return { success: true, result: { totalSize: 3000, finalBlobUrl: 'blob:fake' } };
                case 'beginProxyTask':
                    offscreen.proxy = { taskId: msg.taskId, parts: [], size: 0 };
                    return { success: true };
                case 'appendProxyChunks': {
                    for (const chunk of msg.chunks) {
                        const b64 = typeof chunk === 'string' ? chunk : chunk.base64;
                        const bytes = Buffer.from(b64, 'base64');
                        offscreen.proxy.parts.push(bytes);
                        offscreen.proxy.size += bytes.length;
                    }
                    return { success: true, size: offscreen.proxy.size };
                }
                case 'finishProxyTask': {
                    const parts = offscreen.proxy.parts;
                    offscreen.proxy = null;
                    return { success: true, blobUrl: 'blob:proxy', size: parts.reduce((a, b) => a + b.length, 0) };
                }
                case 'abortProxyTask':
                    offscreen.proxy = null;
                    return { success: true };
                case 'cancelStreamDownload': {
                    const resolve = offscreen.pending;
                    offscreen.pending = null;
                    if (resolve) resolve({ success: false, error: '已取消' });
                    return { success: true };
                }
                case 'pauseStreamDownload':
                    if (!offscreen.pending) return { success: false, error: '任务已结束' };
                    return { success: true, paused: true, completed: 1, total: 2 };
                case 'resumeStreamDownload': {
                    const resolve = offscreen.pending;
                    offscreen.pending = null;
                    if (resolve) resolve({ success: true, result: { totalSize: 3000, finalBlobUrl: 'blob:fake' } });
                    return { success: true };
                }
                case 'keepalive':
                    return { success: true };
                case 'cleanupBlobUrls':
                    return { success: true };
                default:
                    return { success: false, error: `unknown action: ${msg.action}` };
            }
        }
    };

    function emitMessage(message, sender = { id: 'test-ext' }) {
        return new Promise((resolve) => {
            runtimeEvent._emit(message, sender, resolve);
        });
    }

    const chrome = {
        runtime: {
            id: 'test-ext',
            onMessage: runtimeEvent,
            onConnect: connectEvent,
            onSuspend: suspendEvent,
            getURL: (p) => `chrome-extension://test-ext/${p}`,
            getContexts: async () => [{ contextId: 'offscreen-1' }],
            sendMessage: (msg) => offscreen.handle(msg)
        },
        webRequest: {
            onBeforeRequest: makeEvent(),
            onBeforeRedirect: makeEvent(),
            onHeadersReceived: makeEvent()
        },
        tabs: {
            onRemoved: tabEvent,
            handlers: {},
            async get(id) {
                return { id, url: '', title: '' };
            },
            async query() {
                return [];
            },
            async sendMessage(tabId, msg) {
                const handler = this.handlers[msg.action];
                if (!handler) throw new Error('没有 content script 接收端');
                return handler(msg);
            }
        },
        storage,
        action,
        offscreen: { createDocument: async () => ({ contextId: 'created' }), closeDocument: async () => {} },
        downloads
    };

    // 定时器不阻止进程退出：测试里挂起的任务不该把 node --test 拖住 30 分钟
    const setTimeoutLoose = (fn, ms, ...args) => {
        const timer = setTimeout(fn, ms, ...args);
        if (typeof timer.unref === 'function') timer.unref();
        return timer;
    };

    const sandbox = {
        chrome,
        console,
        URL: URLWithoutBlob,
        Blob,
        setTimeout: setTimeoutLoose,
        clearTimeout,
        DOMException,
        AbortSignal,
        atob,
        btoa,
        importScripts: () => {}
    };

    const fetched = [];
    sandbox.fetch = async (url) => {
        fetched.push(url);
        const handler = harness.fetchHandler;
        if (!handler) throw new Error('fetch not configured');
        return handler(url);
    };

    const source = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
    const exportHook = `
;globalThis.__bg = {
    startActualDownload,
    downloadM3U8Video,
    cancelDownload,
    parseM3U8,
    resolveUrl,
    isMasterPlaylist,
    isM3u8Url,
    ivFromSequence,
    parseKeyLine,
    resolveMasterPlaylist,
    fetchPlaylistText,
    pauseDownload,
    resumeDownload,
    setPauseMaxMs: (ms) => { PAUSE_MAX_MS = ms; },
    getQueue: () => downloadQueue.slice(),
    setQueue: (q) => { downloadQueue = q; },
    getDetected: () => Object.fromEntries([...detectedUrls].map(([k, v]) => [k, [...v.keys()]])),
    getAllDetectedUrls
};`;

    vm.createContext(sandbox);
    // 共享模块与其顺序从 background.js 的 importScripts 抽取（单一真源，避免与真实加载顺序漂移）
    for (const rel of importScriptsOf(source)) {
        const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        vm.runInContext(code, sandbox, { filename: rel });
    }
    vm.runInContext(source + exportHook, sandbox, { filename: 'background.js' });

    const harness = {
        sandbox,
        chrome,
        storage,
        storageData,
        localData,
        downloads,
        action,
        offscreen,
        fetched,
        fetchHandler: null,
        emitMessage,
        bg: sandbox.__bg,
        tick: () => new Promise((r) => setTimeout(r, 0)),
        async settle(times = 20) {
            for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
        }
    };

    // background.js 载入时会异步执行 restoreQueue()（清空队列）。测试预置队列前必须等它跑完
    harness.ready = (async () => {
        for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    })();

    return harness;
}

module.exports = { createHarness };

'use strict';

// 渲染层冒烟测试：最近几轮的 bug（key is not defined、折叠行、下钻）都出在这里，
// 而它此前零覆盖。做法：用 happy-dom 载入真实的 popup.html + 按 html 顺序执行脚本，
// 然后用假的 chrome API 驱动一次完整的 detectVideo → render。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Window } = require('happy-dom');

const ROOT = path.join(__dirname, '..');
const { mediaKeyFor, historyKeyFor } = require('../shared/media-key.js');
const KEY_HISTORY = require('../shared/keys.js').HISTORY;

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function makeChrome(entries, options = {}) {
    let localHistory = options.history || {};
    const replies = {
        getAllDetectedUrls: { success: true, tabs: [{ tabId: 5, closed: false, entries, activity: {} }] },
        checkDownloadStatus: options.checkDownloadStatus || { isDownloading: false, queue: [] }
    };
    const sent = [];
    let currentPort = null;

    const makePort = () => {
        const messageListeners = [];
        const disconnectListeners = [];
        const port = {
            onMessage: { addListener: (fn) => messageListeners.push(fn) },
            onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
            disconnect() {},
            postMessage() {},
            _messageListeners: messageListeners,
            _disconnectListeners: disconnectListeners
        };
        currentPort = port;
        return port;
    };

    const chrome = {
        runtime: {
            sendMessage: (msg, callback) => {
                sent.push(msg);
                const res = replies[msg.action] || { success: true };
                if (typeof callback === 'function') {
                    setTimeout(() => callback(res), 0);
                    return undefined;
                }
                return Promise.resolve(res);
            },
            connect: () => makePort(),
            onMessage: { addListener() {} },
            lastError: null
        },
        storage: {
            session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
            local: {
                get: async () => ({ [KEY_HISTORY]: localHistory }),
                remove: async () => {},
                set: async () => {}
            },
            onChanged: { addListener() {} }
        },
        tabs: {
            query: async () => [{ id: 5, url: 'https://x.com/home' }],
            get: async (id) => ({ id, title: '主页 / X', url: 'https://x.com/home' })
        },
        scripting: { executeScript: async () => [] }
    };
    chrome._sent = sent;
    // 测试里模拟后台推来的进度/队列消息
    chrome._emitPort = (msg) => {
        if (currentPort) currentPort._messageListeners.forEach((fn) => fn(msg));
    };
    chrome._emitDisconnect = () => {
        if (currentPort) currentPort._disconnectListeners.forEach((fn) => fn());
    };
    chrome._setReply = (action, reply) => { replies[action] = reply; };
    chrome._setHistory = (history) => { localHistory = history; };
    return chrome;
}

async function mountPopup(entries, options = {}) {
    const win = new Window({ url: 'https://x.com/home' });
    const chrome = makeChrome(entries, options);
    const html = read('popup.html');
    const body = html.slice(html.indexOf('<body>') + 6, html.lastIndexOf('</body>'));

    win.document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/g, '');

    const sandbox = {
        window: win,
        document: win.document,
        chrome,
        console,
        setTimeout,
        clearTimeout,
        URL,
        AbortSignal,
        fetch: async () => {
            throw new Error('fetch not stubbed');
        }
    };
    vm.createContext(sandbox);

    const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    for (const rel of scripts) {
        vm.runInContext(read(rel), sandbox, { filename: rel });
    }

    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    await new Promise((r) => setTimeout(r, 30));
    return { win, sandbox, chrome };
}

const ENTRY = (id, extra = {}) => ({
    url: `https://video.twimg.com/amplify_video/${id}/pl/avc1/1920x1080/${id}.m3u8`,
    origin: 'https://x.com',
    title: '主页 / X',
    lastSeen: Date.now(),
    ...extra
});

test('渲染：主列表默认只显示当前视频，组标题带总数与下钻箭头', async () => {
    const { win } = await mountPopup([ENTRY('1001'), ENTRY('1002'), ENTRY('1003')]);

    const rows = win.document.querySelectorAll('.url-item');
    assert.equal(rows.length, 1, '默认应只渲染 1 条（当前视频）');

    const label = win.document.querySelector('.source-label');
    assert.ok(label, '应有来源分组标题');
    assert.match(label.textContent, /3 个视频/);
    assert.ok(label.classList.contains('drillable'), '有折叠时应可下钻');
    assert.ok(label.querySelector('.drill-arrow'), '应显示 › 箭头');
});

test('渲染：点组标题进入下钻层，能看到全部条目并可返回', async () => {
    const { win } = await mountPopup([ENTRY('2001'), ENTRY('2002'), ENTRY('2003')]);

    win.document.querySelector('.source-label').dispatchEvent(new win.Event('click'));
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(win.document.querySelectorAll('.url-item').length, 3, '下钻层应显示全部 3 条');
    const back = win.document.querySelector('.drill-back');
    assert.ok(back, '下钻层应有返回按钮');

    back.dispatchEvent(new win.Event('click'));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(win.document.querySelectorAll('.url-item').length, 1, '返回后回到主列表');
});

test('渲染：单视频的组不可下钻', async () => {
    const { win } = await mountPopup([ENTRY('3001')]);

    const label = win.document.querySelector('.source-label');
    assert.ok(label);
    assert.ok(!label.classList.contains('drillable'), '只有 1 条时不应可下钻');
    assert.ok(!label.querySelector('.drill-arrow'));
});

test('渲染：下载中的行可以暂停，暂停后按钮变继续且状态文案更新', async () => {
    const entry = ENTRY('4001');
    const key = mediaKeyFor(entry.url);
    const { win, chrome } = await mountPopup([entry]);

    assert.equal(win.document.querySelectorAll('.url-item').length, 1);

    chrome._emitPort({
        type: 'queueUpdate',
        queue: [{ taskId: 't1', url: entry.url, mediaKey: key, status: 'active', percentage: 42 }]
    });
    await new Promise((r) => setTimeout(r, 10));

    const row = win.document.querySelector('.url-item');
    assert.equal(row.dataset.status, 'active');

    const pauseBtn = row.querySelector('.btn-pause');
    assert.ok(pauseBtn, '行内应有暂停按钮');
    assert.ok(!pauseBtn.classList.contains('hidden'), '下载中应显示暂停按钮');
    assert.equal(pauseBtn.textContent, '⏸');
    assert.equal(row.querySelector('.item-status').textContent, '下载中 42%');

    pauseBtn.dispatchEvent(new win.Event('click'));
    await new Promise((r) => setTimeout(r, 10));

    const pauseMsg = chrome._sent.find((m) => m.action === 'pauseDownload');
    assert.ok(pauseMsg, '点击暂停应发出 pauseDownload');
    assert.equal(pauseMsg.taskId, 't1');

    chrome._emitPort({
        type: 'queueUpdate',
        queue: [{ taskId: 't1', url: entry.url, mediaKey: key, status: 'paused', percentage: 42 }]
    });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(row.dataset.status, 'paused');
    assert.equal(row.querySelector('.item-status').textContent, '已暂停 42%');
    assert.equal(pauseBtn.textContent, '▶');
    assert.equal(pauseBtn.title, '继续');
});

test('渲染：队列快照早于列表建好时，渲染后仍显示已暂停', async () => {
    const entry = ENTRY('5001');
    const key = mediaKeyFor(entry.url);
    const { win } = await mountPopup([entry], {
        checkDownloadStatus: {
            isDownloading: true,
            queue: [{ taskId: 't1', url: entry.url, mediaKey: key, status: 'paused', percentage: 42, phase: 'downloading' }]
        }
    });
    await new Promise((r) => setTimeout(r, 20));

    const row = win.document.querySelector('.url-item');
    assert.equal(row.dataset.status, 'paused', '建好列表后要补应用队列快照');
    assert.equal(row.querySelector('.item-status').textContent, '已暂停 42%');
});

test('后台回收后重连：空队列清掉幽灵 paused，行显示已中断并可重新下载', async () => {
    const entry = ENTRY('5002');
    const key = mediaKeyFor(entry.url);
    const hkey = historyKeyFor(entry.url);
    const { win, chrome } = await mountPopup([entry], {
        checkDownloadStatus: {
            isDownloading: true,
            queue: [{ taskId: 't2', url: entry.url, mediaKey: key, status: 'paused', percentage: 30, phase: 'downloading' }]
        }
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(win.document.querySelector('.url-item').dataset.status, 'paused');

    // 模拟 SW 被回收：队列变空、历史里出现 interrupted
    chrome._setReply('checkDownloadStatus', { isDownloading: false, queue: [] });
    chrome._setHistory({
        [hkey]: {
            v: 1,
            name: '主页 / X',
            filename: '',
            at: Date.now(),
            ok: false,
            outcome: 'interrupted',
            error: '暂停期间后台被回收，进度已丢失，可重试',
            live: false
        }
    });
    chrome._emitDisconnect();
    await new Promise((r) => setTimeout(r, 1300));   // 端口 1s 后重连

    const row = win.document.querySelector('.url-item');
    assert.equal(row.dataset.status, 'interrupted', '不应再停留在 paused');
    assert.ok(row.querySelector('.btn-pause').classList.contains('hidden'), '中断后不应显示暂停按钮');

    const retry = row.querySelector('.item-retry');
    assert.ok(retry && !retry.classList.contains('hidden'), '应有行内「重新下载」入口');
    assert.match(row.querySelector('.item-error-text').textContent, /暂停期间后台被回收/);

    retry.dispatchEvent(new win.Event('click'));
    await new Promise((r) => setTimeout(r, 10));
    const msg = chrome._sent.find((m) => m.action === 'downloadM3U8');
    assert.ok(msg, '点重新下载应发出 downloadM3U8');
    assert.equal(msg.m3u8Url, entry.url);
});

test('渲染：准备阶段暂停按钮禁用，进入下载后可点', async () => {
    const entry = ENTRY('5003');
    const key = mediaKeyFor(entry.url);
    const { win, chrome } = await mountPopup([entry]);

    chrome._emitPort({
        type: 'queueUpdate',
        queue: [{ taskId: 't3', url: entry.url, mediaKey: key, status: 'active', phase: 'preparing', percentage: 0 }]
    });
    await new Promise((r) => setTimeout(r, 10));

    let pauseBtn = win.document.querySelector('.url-item .btn-pause');
    assert.ok(!pauseBtn.classList.contains('hidden'));
    assert.equal(pauseBtn.disabled, true, '准备阶段不允许暂停');
    assert.match(pauseBtn.title, /正在获取播放列表/);
    assert.equal(win.document.querySelector('.url-item .item-status').textContent, '准备中…');

    chrome._emitPort({
        type: 'queueUpdate',
        queue: [{ taskId: 't3', url: entry.url, mediaKey: key, status: 'active', phase: 'downloading', percentage: 5 }]
    });
    await new Promise((r) => setTimeout(r, 10));

    pauseBtn = win.document.querySelector('.url-item .btn-pause');
    assert.equal(pauseBtn.disabled, false);
    assert.equal(pauseBtn.title, '暂停');
    assert.equal(win.document.querySelector('.url-item .item-status').textContent, '下载中 5%');
});

test('渲染：暂停中取消要二次确认，取消后显示已取消', async () => {
    const entry = ENTRY('5004');
    const key = mediaKeyFor(entry.url);
    const pausedTask = {
        taskId: 't4',
        url: entry.url,
        mediaKey: key,
        status: 'paused',
        percentage: 30,
        phase: 'downloading'
    };
    const { win, chrome } = await mountPopup([entry], {
        checkDownloadStatus: { isDownloading: true, queue: [pausedTask] }
    });
    await new Promise((r) => setTimeout(r, 20));

    const row = win.document.querySelector('.url-item');
    const dlBtn = row.querySelector('.btn-dl');
    assert.equal(dlBtn.textContent, '⏹');

    dlBtn.dispatchEvent(new win.Event('click'));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(chrome._sent.some((m) => m.action === 'cancelDownload'), false, '第一次点击只进入确认态');
    assert.ok(dlBtn.classList.contains('armed'));
    assert.equal(dlBtn.textContent, '✕');

    // 第二次点击确认；后台队列此时已变空
    chrome._setReply('checkDownloadStatus', { isDownloading: false, queue: [] });
    dlBtn.dispatchEvent(new win.Event('click'));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(chrome._sent.some((m) => m.action === 'cancelDownload'), true);

    chrome._emitPort({ type: 'taskFinished', taskId: 't4', url: entry.url, mediaKey: key, outcome: 'cancelled' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(win.document.querySelector('.url-item .item-status').textContent, '已取消');
});

test('渲染：已有暂停任务时开始新下载，会说明下载位被占用', async () => {
    const a = ENTRY('6001');
    const b = ENTRY('6002');
    const keyA = mediaKeyFor(a.url);
    const { win, chrome } = await mountPopup([a, b]);

    // 下钻层显示两条
    win.document.querySelector('.source-label').dispatchEvent(new win.Event('click'));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(win.document.querySelectorAll('.url-item').length, 2);

    chrome._emitPort({
        type: 'queueUpdate',
        queue: [{ taskId: 't6', url: a.url, mediaKey: keyA, status: 'paused', percentage: 20, phase: 'downloading' }]
    });
    await new Promise((r) => setTimeout(r, 10));

    const rowB = [...win.document.querySelectorAll('.url-item')].find((r) => r.dataset.url === b.url);
    rowB.querySelector('.btn-dl').dispatchEvent(new win.Event('click'));
    await new Promise((r) => setTimeout(r, 20));

    assert.match(win.document.getElementById('status').textContent, /暂停中的下载占用下载位/);
});

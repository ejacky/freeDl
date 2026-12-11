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

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function makeChrome(entries) {
    const replies = {
        getAllDetectedUrls: { success: true, tabs: [{ tabId: 5, closed: false, entries, activity: {} }] }
    };

    return {
        runtime: {
            sendMessage: async (msg) => replies[msg.action] || { success: true },
            connect: () => ({
                onMessage: { addListener() {} },
                onDisconnect: { addListener() {} },
                disconnect() {}
            }),
            onMessage: { addListener() {} },
            lastError: null
        },
        storage: {
            session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
            local: { get: async () => ({}), remove: async () => {}, set: async () => {} },
            onChanged: { addListener() {} }
        },
        tabs: {
            query: async () => [{ id: 5, url: 'https://x.com/home' }],
            get: async (id) => ({ id, title: '主页 / X', url: 'https://x.com/home' })
        },
        scripting: { executeScript: async () => [] }
    };
}

async function mountPopup(entries) {
    const win = new Window({ url: 'https://x.com/home' });
    const html = read('popup.html');
    const body = html.slice(html.indexOf('<body>') + 6, html.lastIndexOf('</body>'));

    win.document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/g, '');

    const sandbox = {
        window: win,
        document: win.document,
        chrome: makeChrome(entries),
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
    return { win, sandbox };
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

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createHarness } = require('./harness');

const MEDIA = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXTINF:4.0,',
    'seg0.ts',
    '#EXTINF:4.0,',
    'seg1.ts'
].join('\n');

const MASTER = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000',
    'low/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2400000',
    'high/index.m3u8'
].join('\n');

function playlistResponse(body) {
    return { ok: true, status: 200, text: async () => body };
}

function makeTask(url, extra = {}) {
    return {
        taskId: `${url}#1`,
        url,
        tabId: 7,
        videoName: 'video',
        status: 'active',
        percentage: 0,
        cancelled: false,
        ...extra
    };
}

test('直连路径：下载完成并保存一次文件', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => playlistResponse(MEDIA);

    await h.bg.startActualDownload(makeTask('https://cdn.example.com/v/index.m3u8'));

    assert.deepEqual(h.offscreen.calls.slice(0, 1), ['startStreamDownload']);
    assert.equal(h.downloads.calls.length, 1);
    assert.equal(h.downloads.calls[0].filename, 'video.mp4');
    assert.equal(h.downloads.calls[0].url, 'blob:fake');
    assert.deepEqual(h.bg.getQueue(), []);
});

test('master playlist：取变体后再解析分片', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = (url) => playlistResponse(url.includes('master') ? MASTER : MEDIA);

    await h.bg.startActualDownload(makeTask('https://cdn.example.com/hls/master.m3u8'));

    const start = h.offscreen.messages.find((m) => m.action === 'startStreamDownload');
    assert.ok(start, '应当启动 offscreen 下载');
    assert.deepEqual(start.segments.map((s) => s.url || s), [
        'https://cdn.example.com/hls/high/seg0.ts',
        'https://cdn.example.com/hls/high/seg1.ts'
    ]);
    assert.equal(h.downloads.calls.length, 1);
});

test('分片失败：报错、不产生文件、不显示成功', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => playlistResponse(MEDIA);
    h.offscreen.mode = 'fail';

    await h.bg.startActualDownload(makeTask('https://cdn.example.com/v/index.m3u8'));

    assert.equal(h.downloads.calls.length, 0, '失败时不应触发浏览器下载');
    assert.ok(h.storageData.lastError, '应记录最后一次错误');
    assert.match(h.storageData.lastError.error, /分片/);
    assert.deepEqual(h.bg.getQueue(), []);
});

test('代理路径：分片走 content script（base64），在 offscreen 组装', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => {
        throw new Error('blocked by hotlink protection');
    };
    h.chrome.tabs.handlers.fetchM3U8 = () => ({ success: true, text: MEDIA });
    h.chrome.tabs.handlers.fetchSegment = (msg) => ({
        success: true,
        base64: Buffer.from(`bytes-of-${msg.url}`).toString('base64')
    });

    await h.bg.startActualDownload(makeTask('https://cdn.example.com/v/index.m3u8'));

    assert.ok(h.offscreen.calls.includes('beginProxyTask'));
    assert.ok(h.offscreen.calls.includes('appendProxyChunks'));
    assert.ok(h.offscreen.calls.includes('finishProxyTask'));
    assert.equal(h.downloads.calls.length, 1);
    assert.equal(h.downloads.calls[0].url, 'blob:proxy');

    const appended = h.offscreen.messages
        .filter((m) => m.action === 'appendProxyChunks')
        .flatMap((m) => m.chunks);
    assert.equal(appended.length, 2);
    assert.equal(Buffer.from(appended[0].base64, 'base64').toString(), 'bytes-of-https://cdn.example.com/v/seg0.ts');
});

test('直连与页面代理都失败：错误保留两条通道各自的原因', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => ({ ok: false, status: 403, text: async () => '' });
    h.chrome.tabs.handlers.fetchM3U8 = () => ({ success: false, error: 'Failed to fetch' });

    await h.bg.startActualDownload(makeTask('https://cdn.example.com/v/index.m3u8'));
    await h.settle(5);

    assert.equal(h.downloads.calls.length, 0, '失败时不应触发浏览器下载');
    assert.equal(
        h.storageData.lastError.error,
        '获取播放列表失败（直连 HTTP 403；代理 Failed to fetch）'
    );
    assert.deepEqual(h.bg.getQueue(), []);
});

test('取消：被取消的任务不会保存，队列里的下一个自动开始', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => playlistResponse(MEDIA);
    h.offscreen.mode = 'hang';

    const t1 = makeTask('https://cdn.example.com/v/a.m3u8');
    const t2 = makeTask('https://cdn.example.com/v/b.m3u8', { status: 'queued' });
    h.bg.setQueue([t1, t2]);

    const running = h.bg.startActualDownload(t1);
    await h.settle(5);

    await h.bg.cancelDownload(t1.taskId);
    await running;
    await h.settle(10);

    const queue = h.bg.getQueue();
    assert.equal(queue.length, 1, '被取消的任务应移出队列');
    assert.equal(queue[0].taskId, t2.taskId);
    assert.equal(queue[0].status, 'active', '下一个任务应自动开始');
    assert.equal(h.downloads.calls.length, 0, '取消的任务不应产生文件');

    if (h.offscreen.pending) h.offscreen.pending({ success: false, error: 'test cleanup' });
});

test('同一 URL 不允许重复入队', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => playlistResponse(MEDIA);
    h.offscreen.mode = 'hang';

    await h.bg.downloadM3U8Video('https://cdn.example.com/v/index.m3u8', 'a', 7);

    h.emitMessage({ action: 'downloadM3U8', m3u8Url: 'https://cdn.example.com/v/index.m3u8', videoName: 'b', tabId: 7 });
    const queue = h.bg.getQueue();
    assert.equal(queue.length, 1);

    if (h.offscreen.pending) h.offscreen.pending({ success: false, error: 'test cleanup' });
});

test('分片活动按视频 ID 记录，能区分正在播放与预加载', async () => {
    const h = createHarness();
    await h.ready;

    const onRequest = h.chrome.webRequest.onBeforeRequest;
    const A = 'https://video.twimg.com/amplify_video/2130630582094995456/pl/avc1/640x360/faFK3XvXN1jjGo5N.m3u8';
    const Aseg = 'https://video.twimg.com/amplify_video/2130630582094995456/vid/avc1/640x360/seg-1.m4s';
    const B = 'https://video.twimg.com/amplify_video/2128124366475202560/pl/avc1/1280x720/MQliBiUM6UC1Whip.m3u8';

    onRequest._emit({ type: 'xmlhttprequest', tabId: 5, url: B, initiator: 'https://x.com' }, {});
    onRequest._emit({ type: 'xmlhttprequest', tabId: 5, url: A, initiator: 'https://x.com' }, {});
    await new Promise((r) => setTimeout(r, 5));
    // 只有 A 还在被拉分片 → A 才是正在播放的
    onRequest._emit({ type: 'xmlhttprequest', tabId: 5, url: Aseg, initiator: 'https://x.com' }, {});

    const res = await h.bg.getAllDetectedUrls();
    const tab = res.tabs.find((t) => t.tabId === 5);
    assert.ok(tab, '应能拿到该标签页的检测结果');
    assert.ok(tab.activity['2130630582094995456'] > tab.activity['2128124366475202560']);
});

test('重复入队返回 alreadyQueued，不再当成失败', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => playlistResponse(MEDIA);
    h.offscreen.mode = 'hang';

    const url = 'https://cdn.example.com/v/index.m3u8';
    const first = await h.emitMessage({ action: 'downloadM3U8', m3u8Url: url, videoName: 'a', tabId: 7 });
    assert.equal(first.success, true);

    // 换 token（同路径）应被识别为同一个视频
    const second = await h.emitMessage({ action: 'downloadM3U8', m3u8Url: `${url}?token=abc`, videoName: 'a', tabId: 7 });
    assert.equal(second.success, true);
    assert.equal(second.alreadyQueued, true);
    assert.equal(h.bg.getQueue().length, 1);

    if (h.offscreen.pending) h.offscreen.pending({ success: false, error: 'test cleanup' });
});

const VIDEO_WITH_ID = 'https://video.twimg.com/amplify_video/2130630582094995456/pl/avc1/640x360/x.m3u8';
const VIDEO_KEY = 'https://video.twimg.com/amplify_video/2130630582094995456/';

test('下载成功写入历史（键按视频 ID 归一化）', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => playlistResponse(MEDIA);

    await h.bg.startActualDownload(makeTask(VIDEO_WITH_ID));
    await h.settle(10);

    const hist = h.localData.history || {};
    assert.ok(hist[VIDEO_KEY], '应按 mediaKeyFor 写入历史');
    assert.equal(hist[VIDEO_KEY].ok, true);
    assert.equal(hist[VIDEO_KEY].v, 1);
    assert.equal(hist[VIDEO_KEY].filename, 'video.mp4');
});

test('分片失败写入失败历史并带原因', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => playlistResponse(MEDIA);
    h.offscreen.mode = 'fail';

    await h.bg.startActualDownload(makeTask(VIDEO_WITH_ID));
    await h.settle(10);

    const hist = h.localData.history || {};
    assert.ok(hist[VIDEO_KEY], '失败也要留记录');
    assert.equal(hist[VIDEO_KEY].ok, false);
    assert.match(hist[VIDEO_KEY].error, /分片/);
});

test('SW 回收后的孤儿任务记为 interrupted，不写成失败', async () => {
    const h = createHarness({
        sessionData: {
            queue: [{
                taskId: 't1',
                url: VIDEO_WITH_ID,
                status: 'active',
                percentage: 40,
                videoName: 'a',
                tabId: 7
            }]
        }
    });
    await h.ready;
    await h.settle(5);

    const hist = h.localData.history || {};
    assert.equal(hist[VIDEO_KEY].outcome, 'interrupted');
});

test('isM3u8Url：覆盖参数形式与无扩展名的播放列表', () => {
    const h = createHarness();
    assert.equal(h.bg.isM3u8Url('https://gw-yvpub.yahoo.co.jp/v1/hls/x/video.m3u8?bw=771&token=a'), true);
    assert.equal(h.bg.isM3u8Url('https://cdn.example.com/play?format=m3u8'), true);
    assert.equal(h.bg.isM3u8Url('https://cdn.example.com/api/v1/stream'), false);
});

test('整页导航不再清空检测结果，只重置播放活动', async () => {
    const h = createHarness();
    await h.ready;

    const onRequest = h.chrome.webRequest.onBeforeRequest;
    const A = 'https://video.twimg.com/amplify_video/2130630582094995456/pl/avc1/640x360/x.m3u8';

    onRequest._emit({ type: 'xmlhttprequest', tabId: 5, url: A, initiator: 'https://x.com' }, {});
    assert.equal(Object.keys(h.bg.getDetected()).length, 1);

    // 页面重载 / 整页跳转：条目要保留（播放列表可能来自缓存，不会再有请求）
    onRequest._emit({ type: 'main_frame', tabId: 5, url: 'https://x.com/someone/status/1' }, {});
    await h.settle(3);

    assert.equal(Object.keys(h.bg.getDetected()).length, 1, '导航后条目应保留');

    const res = await h.bg.getAllDetectedUrls();
    const tab = res.tabs.find(t => t.tabId === 5);
    assert.deepEqual(tab.activity, {}, '导航后播放活动表应被重置');
});

test('跨站导航后两个来源各自保留', async () => {
    const h = createHarness();
    await h.ready;

    const onRequest = h.chrome.webRequest.onBeforeRequest;

    onRequest._emit({ type: 'xmlhttprequest', tabId: 6, url: 'https://a.com/v/1.m3u8', initiator: 'https://a.com' }, {});
    onRequest._emit({ type: 'main_frame', tabId: 6, url: 'https://b.com/page' }, {});
    onRequest._emit({ type: 'xmlhttprequest', tabId: 6, url: 'https://b.com/v/2.m3u8', initiator: 'https://b.com' }, {});
    await h.settle(3);

    const res = await h.bg.getAllDetectedUrls();
    const tab = res.tabs.find(t => t.tabId === 6);
    assert.deepEqual(tab.entries.map(e => e.origin).sort(), ['https://a.com', 'https://b.com']);
});

test('关闭标签页也保留条目并标记为 closed', async () => {
    const h = createHarness();
    await h.ready;

    h.chrome.webRequest.onBeforeRequest._emit(
        { type: 'xmlhttprequest', tabId: 8, url: 'https://a.com/v/1.m3u8', initiator: 'https://a.com' },
        {}
    );
    h.chrome.tabs.onRemoved._emit(8, {});
    await h.settle(3);

    const res = await h.bg.getAllDetectedUrls();
    const tab = res.tabs.find(t => t.tabId === 8);
    assert.ok(tab, '关标签页后条目应保留');
    assert.equal(tab.closed, true);
});


test('Service Worker 与 content script 不再搬运数字数组', () => {
    const bg = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
    const content = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

    assert.ok(!bg.includes('createObjectURL'), 'SW 里不能出现 createObjectURL');
    assert.ok(!content.includes('Array.from(new Uint8Array'), 'content script 不应再用数字数组传二进制');
    assert.ok(!bg.includes('Array.from(new Uint8Array'), 'SW 不应再用数字数组解析二进制');
});

test('同一文档里后捕获的视频也能拿到标题（滚动加载 / token 轮换）', async () => {
    const h = createHarness();
    h.chrome.tabs.get = async (id) => ({ id, url: 'https://x.com/a/1', title: '某个页面标题' });
    const onRequest = h.chrome.webRequest.onBeforeRequest;

    onRequest._emit({
        type: 'xmlhttprequest', tabId: 5, documentId: 'doc1',
        url: 'https://v.twimg.com/pl/avc1/640x360/1.m3u8', initiator: 'https://x.com'
    }, {});
    await h.settle(3);

    onRequest._emit({
        type: 'xmlhttprequest', tabId: 5, documentId: 'doc1',
        url: 'https://v.twimg.com/pl/avc1/640x360/2.m3u8', initiator: 'https://x.com'
    }, {});
    await h.settle(3);

    const res = await h.bg.getAllDetectedUrls();
    const titles = res.tabs[0].entries.map((e) => e.title);
    assert.deepEqual(titles, ['某个页面标题', '某个页面标题']);
});

test('落盘文件名：标题里的非法字符与 Windows 保留名会被处理', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => playlistResponse(MEDIA);

    const task = makeTask('https://cdn.example.com/v/index.m3u8');
    task.videoName = 'Breaking: 标题/含?非法*字符';
    await h.bg.startActualDownload(task);

    const name = h.downloads.calls[0].filename;
    assert.ok(!/[\/:*?"<>|]/.test(name), `文件名仍有非法字符: ${name}`);
    assert.ok(name.endsWith('.mp4'));

    for (const [raw, want] of [['CON', '_CON.mp4'], ['   ', 'video.mp4']]) {
        const t = makeTask('https://cdn.example.com/v/index.m3u8');
        t.videoName = raw;
        await h.bg.startActualDownload(t);
        assert.equal(h.downloads.calls.at(-1).filename, want);
    }
});

test('SPA 路由变化：同一 documentId 下按路由分别取标题（X 首页 → 推文）', async () => {
    const h = createHarness();
    await h.ready;
    const ev = h.chrome.webRequest.onBeforeRequest;

    h.chrome.tabs.get = async (id) => ({ id, url: 'https://x.com/home', title: '主页 / X' });
    ev._emit({
        type: 'xmlhttprequest', tabId: 5, documentId: 'doc1', documentUrl: 'https://x.com/home',
        url: 'https://v.twimg.com/a/pl/avc1/640x360/home1.m3u8', initiator: 'https://x.com'
    }, {});
    await h.settle(3);

    h.chrome.tabs.get = async (id) => ({ id, url: 'https://x.com/u/status/1', title: '推文标题' });
    ev._emit({
        type: 'xmlhttprequest', tabId: 5, documentId: 'doc1', documentUrl: 'https://x.com/u/status/1',
        url: 'https://v.twimg.com/a/pl/avc1/640x360/tweet1.m3u8', initiator: 'https://x.com'
    }, {});
    await h.settle(3);

    const res = await h.bg.getAllDetectedUrls();
    const titles = res.tabs[0].entries.map((e) => e.title).sort();
    assert.deepEqual(titles, ['主页 / X', '推文标题']);
});

test('清除下载历史：由 SW 清，缓存不会把旧记录写回来', async () => {
    const h = createHarness();
    await h.ready;
    h.fetchHandler = () => playlistResponse(MEDIA);

    // 先下载一次，产生一条历史
    await h.bg.startActualDownload(makeTask('https://cdn.example.com/v/index.m3u8'));
    await h.settle(10);
    assert.equal(Object.keys(h.localData.history || {}).length, 1);

    // 清除
    const cleared = await h.emitMessage({ action: 'clearHistory' });
    assert.equal(cleared.success, true);
    assert.equal(Object.keys(h.localData.history || {}).length, 0);

    // 再下载另一个视频：旧记录不能复活
    await h.bg.startActualDownload(makeTask('https://cdn.example.com/v/other.m3u8'));
    await h.settle(10);
    const keys = Object.keys(h.localData.history || {});
    assert.equal(keys.length, 1, `旧记录被写回来了: ${keys.join(',')}`);
});

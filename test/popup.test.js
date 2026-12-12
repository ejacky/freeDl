'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

// 截图里那条推文页面上被捕获的真实链接（4 个视频，13 条 → 4 组）
const X_URLS = [
    'https://video.twimg.com/amplify_video/2130630582094995456/pl/avc1/480x270/e6_Jnn7cul9ogBlN.m3u8',
    'https://video.twimg.com/amplify_video/2130630582094995456/pl/mp4a/32000/lyfY03WnZwcojxHug.m3u8',
    'https://video.twimg.com/amplify_video/2130630582094995456/pl/mp4a/64000/5AbLJ756KXJQGCr.m3u8',
    'https://video.twimg.com/amplify_video/2130630582094995456/pl/avc1/640x360/faFK3XvXN1jjGo5N.m3u8',
    'https://video.twimg.com/amplify_video/2130870450213572609/pl/avc1/720x900/TNhMLhTaSTaA91.m3u8',
    'https://video.twimg.com/amplify_video/2130870450213572609/pl/mp4a/128000/TxqLgEwl5VhF00.m3u8',
    'https://video.twimg.com/ext_tw_video/21351254432847744/pu/pl/avc1/640x360/hHcIL7-l7_Lte5V.m3u8',
    'https://video.twimg.com/ext_tw_video/21351254432847744/pu/pl/mp4a/64000/HTPpP8k97q6v8Cn.m3u8',
    'https://video.twimg.com/amplify_video/2128124366475202560/pl/avc1/1280x720/MQliBiUM6UC1Whip.m3u8',
    'https://video.twimg.com/amplify_video/2128124366475202560/pl/mp4a/128000/W-A9mQRsYiq3Q7XF.m3u8'
];

const MEDIA_PLAYLIST = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXTINF:4.0,',
    'seg0.ts',
    '#EXTINF:4.0,',
    'seg1.ts'
].join('\n');

function loadPopup(fetchImpl) {
    const sandbox = {
        document: { addEventListener: () => {} },
        chrome: {},
        console,
        URL,
        AbortSignal,
        setTimeout,
        clearTimeout,
        fetch: fetchImpl || (async () => { throw new Error('fetch not configured'); })
    };
    vm.createContext(sandbox);

    // 严格按 popup.html 的脚本顺序加载（含 shared/*），与真实页面一致
    const html = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
    for (const m of html.matchAll(/<script[^>]*src="([^"]+)"/g)) {
        const rel = m[1];
        vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox, { filename: rel });
    }
    return sandbox;
}

function mediaResponse(url) {
    return { ok: true, status: 200, url, text: async () => MEDIA_PLAYLIST };
}

function toFlat(urls) {
    return urls.map((url, index) => ({
        url,
        tabId: 7,
        pageUrl: 'https://x.com',
        order: index
    }));
}

test('分组键：真实页面 13 条链接收敛成 7 组', () => {
    const popup = loadPopup();
    const urls = X_URLS.concat([
        'https://cdn.example.com/video/1234567890/index.m3u8',
        'https://cdn.example.com/video/9876543210/index.m3u8',
        'https://cdn.example.com/hls/index.m3u8'
    ]);
    const keys = new Set(urls.map((u) => popup.FreeDlMedia.mediaKeyFor(u)));
    assert.equal(keys.size, 7);
    assert.ok(keys.has('https://video.twimg.com/amplify_video/2130630582094995456/'));
});

test('文件名里的数字不会被误判成视频 ID', () => {
    const popup = loadPopup();
    // 上一版实测踩过的坑：.m3u8 里的数字让文件名看起来像 ID
    assert.equal(popup.FreeDlMedia.looksLikeIdSegment('e6_Jnn7cul9ogBlN.m3u8'), false);
    assert.equal(popup.FreeDlMedia.looksLikeIdSegment('1280x720'), false);
    assert.equal(popup.FreeDlMedia.looksLikeIdSegment('amplify_video'), false);
    assert.equal(popup.FreeDlMedia.looksLikeIdSegment('2130630582094995456'), true);
});

test('音轨识别：mp4a 目录段算音轨，avc1 不算', () => {
    const popup = loadPopup();
    assert.equal(popup.isAudioPath(X_URLS[1]), true);
    assert.equal(popup.isAudioPath(X_URLS[0]), false);
});

test('collectVideos：4 个视频不会因为码率和音轨变成多行', async () => {
    const popup = loadPopup(async (url) => mediaResponse(url));
    const items = await popup.collectVideos(toFlat(X_URLS));

    assert.equal(items.length, 4, '4 个视频应当只有 4 行');

    const main = items.find((i) => i.url.includes('2130630582094995456'));
    assert.ok(main, '主视频应当在列表里');
    assert.ok(main.url.includes('avc1/640x360'), '同组应选分辨率最高的视频流而不是音轨');
    assert.equal(main.hasSeparateAudio, true, '音轨被吃掉要标记出来');
});

test('collectVideos：不同视频仍然分开，无 ID 的 URL 独立成行', async () => {
    const popup = loadPopup(async (url) => mediaResponse(url));
    const items = await popup.collectVideos(toFlat([
        'https://cdn.example.com/video/1234567890/index.m3u8',
        'https://cdn.example.com/video/9876543210/index.m3u8',
        'https://cdn.example.com/hls/index.m3u8'
    ]));
    assert.equal(items.length, 3);
});

test('collectVideos：同路径不同 token 只留一条', async () => {
    const popup = loadPopup(async (url) => mediaResponse(url));
    const items = await popup.collectVideos(toFlat([
        'https://cdn.example.com/hls/index.m3u8?token=a',
        'https://cdn.example.com/hls/index.m3u8?token=b'
    ]));
    assert.equal(items.length, 1);
});

test('dropChildrenOfMasters：master 的变体与音轨不单独成行', () => {
    const popup = loadPopup();
    const entries = [
        { url: 'https://cdn.example.com/hls/master.m3u8', isMaster: true, variantUrls: ['https://cdn2.example.com/v/720/index.m3u8'], audioUrls: ['https://cdn2.example.com/a/audio.m3u8'] },
        { url: 'https://cdn2.example.com/v/720/index.m3u8', isMaster: false, variantUrls: [], audioUrls: [] },
        { url: 'https://cdn2.example.com/a/audio.m3u8', isMaster: false, variantUrls: [], audioUrls: [] },
        { url: 'https://cdn3.example.com/other/index.m3u8', isMaster: false, variantUrls: [], audioUrls: [] }
    ];
    const kept = popup.dropChildrenOfMasters(entries);
    assert.deepEqual(kept.map((e) => e.url), [
        'https://cdn.example.com/hls/master.m3u8',
        'https://cdn3.example.com/other/index.m3u8'
    ]);
});

test('validateM3u8：404 直接判定为非播放列表，403 仍保留为受限', async () => {
    const notFound = loadPopup(async (url) => ({ ok: false, status: 404, url, text: async () => '' }));
    assert.equal((await notFound.validateM3u8('https://cdn.example.com/x.m3u8')).definitive, true);

    const forbidden = loadPopup(async (url) => ({ ok: false, status: 403, url, text: async () => '' }));
    const info = await forbidden.validateM3u8('https://cdn.example.com/y.m3u8');
    assert.equal(info.needsProxy, true);
    assert.ok(!info.definitive);
});

test('idToken 能跨路径关联同一个视频（播放列表与分片）', () => {
    const popup = loadPopup();
    assert.equal(popup.FreeDlMedia.idToken(X_URLS[0]), '2130630582094995456');
    assert.equal(
        popup.FreeDlMedia.idToken('https://video.twimg.com/amplify_video/2130630582094995456/vid/avc1/640x360/seg-1.m4s'),
        '2130630582094995456'
    );
    assert.equal(popup.FreeDlMedia.idToken('https://cdn.example.com/hls/index.m3u8'), null);
});

test('pickCurrentVideoUrl：活动时间优先，其次最近检测', () => {
    const popup = loadPopup();
    assert.equal(popup.pickCurrentVideoUrl([
        { url: 'a', lastActivity: 0, order: 1 },
        { url: 'b', lastActivity: 500, order: 0 },
        { url: 'c', lastActivity: 500, order: 5 }
    ]), 'c');
    assert.equal(popup.pickCurrentVideoUrl([
        { url: 'x', lastActivity: 0, order: 2 },
        { url: 'y', lastActivity: 0, order: 7 }
    ]), 'y');
    assert.equal(popup.pickCurrentVideoUrl([]), null);
});

test('composeDisplayNames：同名视频加序号区分', () => {
    const popup = loadPopup();
    const items = [
        { baseName: '推文标题' },
        { baseName: '推文标题' },
        { baseName: '推文标题' }
    ];
    popup.composeDisplayNames(items);
    assert.deepEqual(items.map((i) => i.displayName), ['推文标题', '推文标题（2）', '推文标题（3）']);
});

test('composeDisplayNames：不同名不加序号，空名用序号兜底', () => {
    const popup = loadPopup();
    const items = [
        { baseName: 'A' },
        { baseName: 'B' },
        { baseName: '' },
        { baseName: '  ' }
    ];
    popup.composeDisplayNames(items);
    assert.deepEqual(items.map((i) => i.displayName), ['A', 'B', '视频 3', '视频 4']);
});

test('escapeHtml：页面标题里的标签不会注入 DOM', () => {
    const popup = loadPopup();
    assert.equal(popup.escapeHtml('<img src=x onerror=1>'), '&lt;img src=x onerror=1&gt;');
    assert.equal(popup.escapeHtml('a & "b"'), 'a &amp; &quot;b&quot;');
    assert.equal(popup.escapeHtml(null), '');
});

test('resolveStatus：队列与终态的优先级', () => {
    const popup = loadPopup();
    const q = new Map([
        ['k1', { status: 'active' }],
        ['k2', { status: 'saving' }],
        ['k3', { status: 'queued' }],
        ['k4', { status: 'paused' }]
    ]);
    assert.equal(popup.resolveStatus({ mediaKey: 'k2', baseStatus: 'downloaded' }, q), 'saving');
    assert.equal(popup.resolveStatus({ mediaKey: 'k1', baseStatus: 'downloaded' }, q), 'active');
    assert.equal(popup.resolveStatus({ mediaKey: 'k4', baseStatus: 'downloaded' }, q), 'paused');
    assert.equal(popup.resolveStatus({ mediaKey: 'k3', baseStatus: 'available' }, q), 'queued');
    assert.equal(popup.resolveStatus({ mediaKey: 'k9', baseStatus: 'downloaded' }, q), 'downloaded');
    assert.equal(popup.resolveStatus({ mediaKey: 'k9', baseStatus: 'failed' }, q), 'failed');
    assert.equal(popup.resolveStatus({ mediaKey: 'k9' }, q), 'available');
    assert.equal(popup.resolveStatus({ mediaKey: 'k1', unsupported: true }, q), 'unsupported');
});

test('statusLabel：每个状态都有文案，排队取真实位置', () => {
    const popup = loadPopup();
    const queue = [
        { mediaKey: 'a', status: 'queued' },
        { mediaKey: 'b', status: 'queued' }
    ];
    assert.equal(popup.statusLabel({ status: 'available' }, queue), '可下载');
    assert.equal(popup.statusLabel({ status: 'downloaded' }, queue), '已下载');
    assert.equal(popup.statusLabel({ status: 'failed' }, queue), '下载失败');
    assert.equal(popup.statusLabel({ status: 'interrupted' }, queue), '已中断');
    assert.equal(popup.statusLabel({ status: 'unsupported' }, queue), '暂不支持');
    assert.equal(popup.statusLabel({ status: 'saving' }, queue), '正在保存…');
    assert.equal(popup.statusLabel({ status: 'active', percentage: 42 }, queue), '下载中 42%');
    assert.equal(popup.statusLabel({ status: 'active', phase: 'preparing', percentage: 0 }, queue), '准备中…');
    assert.equal(popup.statusLabel({ status: 'paused', percentage: 42 }, queue), '已暂停 42%');
    assert.equal(popup.statusLabel({ status: 'available', sessionCancelled: true }, queue), '已取消');
    assert.equal(popup.statusLabel({ status: 'queued', mediaKey: 'b' }, queue), '排队中 #2');
    assert.equal(popup.statusLabel({ status: 'queued', mediaKey: 'zzz' }, queue), '排队中');
});

test('isInFlightStatus：暂停中的任务仍算在途（不能被当成可重新下载）', () => {
    const popup = loadPopup();
    assert.equal(popup.isInFlightStatus('active'), true);
    assert.equal(popup.isInFlightStatus('paused'), true);
    assert.equal(popup.isInFlightStatus('queued'), true);
    assert.equal(popup.isInFlightStatus('saving'), true);
    assert.equal(popup.isInFlightStatus('failed'), false);
    assert.equal(popup.isInFlightStatus('downloaded'), false);
});

test('nextBaseStatus：取消不改状态，重试成功覆盖失败', () => {
    const popup = loadPopup();
    assert.deepEqual(popup.nextBaseStatus('available', 'cancelled'), { baseStatus: 'available', errorMessage: '' });
    assert.deepEqual(popup.nextBaseStatus('failed', 'downloaded'), { baseStatus: 'downloaded', errorMessage: '' });
    assert.deepEqual(popup.nextBaseStatus('available', 'failed', 'HTTP 403'), { baseStatus: 'failed', errorMessage: 'HTTP 403' });
    assert.equal(popup.nextBaseStatus('downloaded', 'interrupted', 'SW 回收').baseStatus, 'interrupted');
});

test('historyKeyFor：同 ID 不同码率/不同 token 同键，无 ID 带 query 不匹配', () => {
    const popup = loadPopup();
    const a = 'https://video.twimg.com/amplify_video/2130630582094995456/pl/avc1/640x360/x.m3u8';
    const b = 'https://video.twimg.com/amplify_video/2130630582094995456/pl/mp4a/32000/y.m3u8';
    assert.equal(popup.FreeDlMedia.historyKeyFor(a), popup.FreeDlMedia.historyKeyFor(b));
    assert.equal(popup.FreeDlMedia.historyKeyFor(a), popup.FreeDlMedia.historyKeyFor(`${a}?token=zzz`));
    // 无 ID 且带 query：宁可漏报，也不把两个不同视频判成一个
    assert.equal(popup.FreeDlMedia.historyKeyFor('https://cdn.example.com/play.m3u8?v=1'), null);
    assert.equal(popup.FreeDlMedia.historyKeyFor('https://cdn.example.com/hls/index.m3u8'), 'https://cdn.example.com/hls/index.m3u8');
});

test('baseStatusFromHistory：无记录=可下载，中断与失败要区分', () => {
    const popup = loadPopup();
    assert.equal(popup.baseStatusFromHistory(undefined), 'available');
    assert.equal(popup.baseStatusFromHistory({ ok: true }), 'downloaded');
    assert.equal(popup.baseStatusFromHistory({ ok: false }), 'failed');
    assert.equal(popup.baseStatusFromHistory({ ok: false, outcome: 'interrupted' }), 'interrupted');
});

test('pruneThumbCache：只保留最近的 N 条，坏数据丢弃', () => {
    const popup = loadPopup();
    const kept = popup.pruneThumbCache({
        a: { src: 'sa', at: 1 },
        b: { src: 'sb', at: 3 },
        c: { src: 'sc', at: 2 },
        d: { at: 4 },          // 没有 src
        e: null                // 脏数据
    }, 2);

    assert.deepEqual(Object.keys(kept), ['b', 'c']);
});

test('validateM3u8：master 取子清单算时长，失败时退回未知', async () => {
    const masterUrl = 'https://cdn.example.com/hls/master.m3u8';
    const variantUrl = 'https://cdn.example.com/hls/720/index.m3u8';
    const master = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000',
        '720/index.m3u8'
    ].join('\n');
    const variant = ['#EXTM3U', '#EXTINF:4.0,', 'a.ts', '#EXTINF:4.0,', 'b.ts'].join('\n');

    const ok = loadPopup(async (url) => ({
        ok: true,
        status: 200,
        url,
        text: async () => (url === masterUrl ? master : variant)
    }));
    const info = await ok.validateM3u8(masterUrl);
    assert.equal(info.isMaster, true);
    assert.equal(info.durationSec, 8);
    assert.equal(info.duration, '0:08');

    // 子清单取不到 → 保留「主播放列表」语义
    const failing = loadPopup(async (url) => (
        url === masterUrl
            ? { ok: true, status: 200, url, text: async () => master }
            : { ok: false, status: 404, url, text: async () => '' }
    ));
    const info2 = await failing.validateM3u8(masterUrl);
    assert.equal(info2.durationSec, 0);
    assert.equal(info2.duration, null);
});

test('validateM3u8：AES-128 标记为加密而非不支持，SAMPLE-AES 与 BYTERANGE 仍不支持', async () => {
    const aes = ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="k.bin"', '#EXTINF:4,', 'a.ts'].join('\n');
    const p1 = loadPopup(async (url) => ({ ok: true, status: 200, url, text: async () => aes }));
    const info1 = await p1.validateM3u8('https://cdn.example.com/e.m3u8');
    assert.equal(info1.encrypted, true);
    assert.equal(info1.unsupported, false);

    const sample = ['#EXTM3U', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k.bin"', '#EXTINF:4,', 'a.ts'].join('\n');
    const p2 = loadPopup(async (url) => ({ ok: true, status: 200, url, text: async () => sample }));
    assert.equal((await p2.validateM3u8('https://cdn.example.com/s.m3u8')).unsupported, true);

    const byterange = ['#EXTM3U', '#EXTINF:4,', '#EXT-X-BYTERANGE:10@0', 'a.m4s'].join('\n');
    const p3 = loadPopup(async (url) => ({ ok: true, status: 200, url, text: async () => byterange }));
    assert.equal((await p3.validateM3u8('https://cdn.example.com/b.m3u8')).unsupported, true);

    const normal = loadPopup(async (url) => ({ ok: true, status: 200, url, text: async () => '#EXTM3U\n#EXTINF:4,\na.ts' }));
    const info4 = await normal.validateM3u8('https://cdn.example.com/n.m3u8');
    assert.equal(info4.unsupported, false);
    assert.equal(info4.encrypted, false);
});

test('buildSourceGroups：按 (tabId, origin) 分组，同源不同标签页不合并', () => {
    const popup = loadPopup();
    const groups = popup.buildSourceGroups([
        { tabId: 1, origin: 'https://a.com', url: 'u1', lastSeen: 10, order: 1 },
        { tabId: 1, origin: 'https://a.com', url: 'u2', lastSeen: 20, order: 2 },
        { tabId: 1, origin: 'https://b.com', url: 'u3', lastSeen: 30, order: 3 },
        { tabId: 2, origin: 'https://a.com', url: 'u4', lastSeen: 40, order: 4 }
    ]);
    assert.equal(groups.length, 3);

    const a = groups.find((g) => g.tabId === 1 && g.origin === 'https://a.com');
    assert.equal(a.entries.length, 2);
    assert.equal(a.lastSeen, 20);
});

test('planPrimaryGroupKeys：当前标签页优先，否则展开最近来源', () => {
    const popup = loadPopup();
    const groups = [
        { key: 'k1', tabId: 1, lastSeen: 10 },
        { key: 'k2', tabId: 2, lastSeen: 99 }
    ];
    assert.deepEqual(popup.planPrimaryGroupKeys(groups, 2), ['k2']);
    assert.deepEqual(popup.planPrimaryGroupKeys(groups, 7), ['k2']);
    assert.deepEqual(popup.planPrimaryGroupKeys([], 1), []);
});

test('proxyTabIdFor：只有来源与 tab 当前页面一致才允许走代理', () => {
    const popup = loadPopup();
    const tabInfo = new Map([
        [1, { url: 'https://a.com/page', title: 'A' }],
        [2, { url: 'https://b.com/page', title: 'B' }]
    ]);
    assert.equal(popup.proxyTabIdFor({ tabId: 1, sourceOrigin: 'https://a.com' }, tabInfo), 1);
    assert.equal(popup.proxyTabIdFor({ tabId: 2, sourceOrigin: 'https://a.com' }, tabInfo), 0);
    assert.equal(popup.proxyTabIdFor({ tabId: 9, sourceOrigin: 'https://a.com' }, tabInfo), 0);
});

test('validateM3u8：带出数值时长，展示仍用格式化字符串', async () => {
    const popup = loadPopup(async (url) => ({
        ok: true,
        status: 200,
        url,
        text: async () => '#EXTM3U\n#EXTINF:4.0,\na.ts\n#EXTINF:4.0,\nb.ts'
    }));
    const info = await popup.validateM3u8('https://cdn.example.com/v/index.m3u8');
    assert.equal(info.durationSec, 8);
    assert.equal(info.duration, '0:08');
});

test('planThumbs：4 个视频各得一张图，且与分辨率一致', () => {
    const popup = loadPopup();
    const items = [
        { url: 'https://v.tw/img/avc1/480x270/a.m3u8', durationSec: 10 },
        { url: 'https://v.tw/img/avc1/640x360/b.m3u8', durationSec: 12 },
        { url: 'https://v.tw/img/avc1/720x900/c.m3u8', durationSec: 15 },
        { url: 'https://v.tw/img/avc1/1280x720/d.m3u8', durationSec: 20 }
    ];
    const thumbs = [
        { duration: 10, w: 480, h: 270, area: 100, paused: true, readyState: 4, dataUrl: 'd1' },
        { duration: 12, w: 640, h: 360, area: 100, paused: true, readyState: 4, dataUrl: 'd2' },
        { duration: 15, w: 720, h: 900, area: 100, paused: true, readyState: 4, dataUrl: 'd3' },
        { duration: 20, w: 1280, h: 720, area: 100, paused: true, readyState: 4, dataUrl: 'd4' }
    ];

    const assigned = popup.planThumbs(items, thumbs, null);
    assert.equal(assigned.size, 4);
    assert.equal(assigned.get(items[0].url).src, 'd1');
    assert.equal(assigned.get(items[1].url).src, 'd2');
    assert.equal(assigned.get(items[2].url).src, 'd3');
    assert.equal(assigned.get(items[3].url).src, 'd4');
});

test('planThumbs：分辨率信息不足时，唯一才匹配，多候选就占位', () => {
    const popup = loadPopup();

    // 条目无分辨率信息，但只有一个同时长候选 → 匹配
    const unique = popup.planThumbs(
        [{ url: 'https://cdn.example.com/v/a.m3u8', durationSec: 10 }],
        [{ duration: 10, w: 640, h: 360, area: 10, paused: true, readyState: 4, dataUrl: 'x' }],
        null
    );
    assert.equal(unique.size, 1);

    // 同一时长有两个候选 → 无法判断，占位
    const ambiguous = popup.planThumbs(
        [{ url: 'https://cdn.example.com/v/a.m3u8', durationSec: 10 }],
        [
            { duration: 10, w: 640, h: 360, area: 10, paused: true, readyState: 4, dataUrl: 'x' },
            { duration: 10, w: 480, h: 270, area: 10, paused: true, readyState: 4, dataUrl: 'y' }
        ],
        null
    );
    assert.equal(ambiguous.size, 0);

    // 同分辨率 + 同时长，两个条目只有一个 thumb → 并列，全部放弃
    const tie = popup.planThumbs(
        [
            { url: 'https://v.tw/avc1/640x360/a.m3u8', durationSec: 10 },
            { url: 'https://v.tw/avc1/640x360/b.m3u8', durationSec: 10 }
        ],
        [{ duration: 10, w: 640, h: 360, area: 10, paused: true, readyState: 4, dataUrl: 'x' }],
        null
    );
    assert.equal(tie.size, 0);
});

test('planThumbs：当前视频不再被分辨率否决（码率切换后仍能出图）', () => {
    const popup = loadPopup();
    // 清单是最高档 1280×720，播放器实际渲染 640×360 —— 之前会因此变灰
    const items = [{ url: 'https://v.tw/avc1/1280x720/cur.m3u8', durationSec: 14 }];
    const assigned = popup.planThumbs(
        items,
        [{ duration: 14, w: 640, h: 360, area: 500, paused: false, readyState: 4, dataUrl: 'frame' }],
        items[0].url
    );
    assert.equal(assigned.get(items[0].url).src, 'frame');
});

test('looksLikePlaylistUrl：只认明确的播放列表形态', () => {
    const popup = loadPopup();
    assert.equal(popup.looksLikePlaylistUrl('https://cdn.example.com/v/index.m3u8'), true);
    assert.equal(popup.looksLikePlaylistUrl('https://cdn.example.com/v/index.m3u8?token=a'), true);
    assert.equal(popup.looksLikePlaylistUrl('https://cdn.example.com/play?format=m3u8'), true);
    assert.equal(popup.looksLikePlaylistUrl('https://dsb.yahoo.co.jp/api/v1/stream'), false);
});

test('collectVideos：播放列表校验失败时降级保留为「受限」，不静默消失', async () => {
    const popup = loadPopup(async () => ({ ok: false, status: 404, url: '', text: async () => '' }));

    const kept = await popup.collectVideos([
        { url: 'https://cdn.example.com/v/index.m3u8', tabId: 1, pageUrl: 'https://a.com', order: 0 }
    ]);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].needsProxy, true);

    // 泛匹配命中但不是播放列表 → 仍然丢弃
    const dropped = await popup.collectVideos([
        { url: 'https://cdn.example.com/api/stream/123', tabId: 2, pageUrl: 'https://b.com', order: 1 }
    ]);
    assert.equal(dropped.length, 0);
});

test('planThumbs：当前视频优先，且时长对不上就不绑定', () => {
    const popup = loadPopup();
    const items = [{ url: 'https://v.tw/avc1/640x360/cur.m3u8', durationSec: 14 }];

    // 面积最大的 video 时长 20s，与当前视频对不上 → 不绑定
    const mismatch = popup.planThumbs(
        items,
        [{ duration: 20, w: 640, h: 360, area: 999, paused: false, readyState: 4, dataUrl: 'big' }],
        items[0].url
    );
    assert.equal(mismatch.size, 0);

    // 时长正确的那一个会被选中（即使面积小）
    const ok = popup.planThumbs(
        items,
        [
            { duration: 20, w: 640, h: 360, area: 999, paused: false, readyState: 4, dataUrl: 'big' },
            { duration: 14, w: 640, h: 360, area: 10, paused: false, readyState: 4, dataUrl: 'right' }
        ],
        items[0].url
    );
    assert.equal(ok.get(items[0].url).src, 'right');
});

test('planThumbs：无效的 thumb 一律不参与', () => {
    const popup = loadPopup();
    const items = [{ url: 'https://v.tw/avc1/640x360/a.m3u8', durationSec: 10 }];
    const assigned = popup.planThumbs(items, [
        { duration: Infinity, w: 640, h: 360, area: 10, readyState: 4, dataUrl: 'inf' },
        { duration: 10, w: 640, h: 360, area: 10, readyState: 1, dataUrl: 'notReady' },
        { duration: 10, w: 640, h: 360, area: 0, readyState: 4, dataUrl: 'hidden' },
        { duration: 10, w: 640, h: 360, area: 10, readyState: 4 }
    ], null);
    assert.equal(assigned.size, 0);
});

test('isSafePosterUrl：只接受 https 与 data:image', () => {
    const popup = loadPopup();
    assert.equal(popup.isSafePosterUrl('https://cdn.example.com/a.jpg'), true);
    assert.equal(popup.isSafePosterUrl('data:image/jpeg;base64,AAA'), true);
    assert.equal(popup.isSafePosterUrl('http://cdn.example.com/a.jpg'), false);
    assert.equal(popup.isSafePosterUrl('blob:https://x.com/uuid'), false);
    assert.equal(popup.isSafePosterUrl('javascript:alert(1)'), false);
    assert.equal(popup.isSafePosterUrl(''), false);
});

test('dropChildrenOfMasters：master 与变体同路径（只差 query）时不能把 master 自己删掉', () => {
    const popup = loadPopup();
    const masterUrl = 'https://gw-yvpub.yahoo.co.jp/v1/hls/123/video.m3u8?https=1&token=a';
    const variantUrl = 'https://gw-yvpub.yahoo.co.jp/v1/hls/123/video.m3u8?bw=771&token=a';

    const kept = popup.dropChildrenOfMasters([
        { url: masterUrl, isMaster: true, variantUrls: [variantUrl], audioUrls: [] },
        { url: variantUrl, isMaster: false, variantUrls: [], audioUrls: [] }
    ]);
    assert.deepEqual(kept.map((e) => e.url), [masterUrl]);
});

test('collectVideos：master 与变体同路径时仍能产出一条视频', async () => {
    const masterUrl = 'https://gw-yvpub.yahoo.co.jp/v1/hls/123/video.m3u8?https=1&token=a';
    const master = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=771',
        'video.m3u8?bw=771&token=a'
    ].join('\n');

    const popup = loadPopup(async (url) => ({ ok: true, status: 200, url, text: async () => master }));
    const items = await popup.collectVideos([
        { url: masterUrl, tabId: 1, pageUrl: 'https://news.yahoo.co.jp', order: 0 }
    ]);

    assert.equal(items.length, 1);
    assert.equal(items[0].isMaster, true);
});

test('validateM3u8：master 解析出变体与音轨的绝对地址', async () => {
    const master = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="audio/track.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="a"',
        '720/index.m3u8'
    ].join('\n');
    const popup = loadPopup(async (url) => ({ ok: true, status: 200, url, text: async () => master }));
    const info = await popup.validateM3u8('https://cdn.example.com/hls/master.m3u8');

    assert.equal(info.isMaster, true);
    assert.deepEqual(info.variantUrls, ['https://cdn.example.com/hls/720/index.m3u8']);
    assert.deepEqual(info.audioUrls, ['https://cdn.example.com/hls/audio/track.m3u8']);
});

test('pickRepresentative：最近活动优先，没有活动取最近捕获', () => {
    const popup = loadPopup();

    const picked = popup.pickRepresentative([
        { url: 'a', lastActivity: 0, lastSeen: 300 },
        { url: 'b', lastActivity: 500, lastSeen: 100 },
        { url: 'c', lastActivity: 0, lastSeen: 900 }
    ]);
    assert.equal(picked.url, 'b');

    const noActivity = popup.pickRepresentative([
        { url: 'x', lastActivity: 0, lastSeen: 100 },
        { url: 'y', lastActivity: 0, lastSeen: 700 }
    ]);
    assert.equal(noActivity.url, 'y');

    assert.equal(popup.pickRepresentative([]), null);
});

test('canDrill / sortByRecency：下钻入口与详情层排序', () => {
    const popup = loadPopup();

    assert.equal(popup.canDrill(12, 1), true);
    assert.equal(popup.canDrill(1, 1), false);
    assert.equal(popup.canDrill(0, 0), false);

    const sorted = popup.sortByRecency([
        { url: 'a', lastActivity: 0, lastSeen: 100 },
        { url: 'b', lastActivity: 300, lastSeen: 50 },
        { url: 'c', lastActivity: 0, lastSeen: 900 }
    ]);
    assert.deepEqual(sorted.map((i) => i.url), ['b', 'c', 'a']);
});

test('formatRelativeTime：历史失败的相对时间', () => {
    const popup = loadPopup();
    const now = Date.parse('2026-12-11T12:00:00Z');

    assert.equal(popup.formatRelativeTime(0, now), '');
    assert.equal(popup.formatRelativeTime(now - 30 * 1000, now), '刚刚');
    assert.equal(popup.formatRelativeTime(now - 5 * 60 * 1000, now), '5 分钟前');
    assert.equal(popup.formatRelativeTime(now - 3 * 3600 * 1000, now), '3 小时前');
    assert.equal(popup.formatRelativeTime(now - 2 * 86400 * 1000, now), '2 天前');
    assert.equal(popup.formatRelativeTime(now - 40 * 86400 * 1000, now), '1 个月前');
});

test('statusLabel：本会话失败叫「下载失败」，历史失败叫「上次失败 · 时间」', () => {
    const popup = loadPopup();
    const now = Date.now();

    assert.equal(popup.statusLabel({ status: 'failed', sessionFailed: true }, []), '下载失败');
    assert.equal(
        popup.statusLabel({ status: 'failed', sessionFailed: false, historyAt: now - 2 * 86400 * 1000 }, []),
        '上次失败 · 2 天前'
    );
    assert.equal(popup.statusLabel({ status: 'failed' }, []), '下载失败');
});

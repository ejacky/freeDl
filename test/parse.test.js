'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createHarness } = require('./harness');

const h = createHarness();
const { parseM3U8, resolveUrl, isMasterPlaylist, resolveMasterPlaylist } = h.bg;

const MASTER = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
    'low/index.m3u8?token=abc',
    '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720',
    '//cdn2.example.com/high/index.m3u8'
].join('\n');

const MEDIA = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXTINF:4.0,',
    'seg0.ts',
    '#EXTINF:4.0,',
    'seg1.ts'
].join('\n');

test('isMasterPlaylist 用内容判定', () => {
    assert.equal(isMasterPlaylist(MASTER), true);
    assert.equal(isMasterPlaylist(MEDIA), false);
});

test('resolveMasterPlaylist 选最高码率，且能解析协议相对地址', () => {
    const best = resolveMasterPlaylist(MASTER, 'https://cdn.example.com/hls/master.m3u8');
    assert.equal(best, 'https://cdn2.example.com/high/index.m3u8');
});

test('resolveUrl 交给 WHATWG：协议相对 / 大写 scheme / ../', () => {
    const base = 'https://cdn.example.com/a/b/index.m3u8';
    assert.equal(resolveUrl('//other.example.com/x/seg.ts', base), 'https://other.example.com/x/seg.ts');
    assert.equal(resolveUrl('HTTPS://Other.example.com/x/seg.ts', base), 'https://other.example.com/x/seg.ts');
    assert.equal(resolveUrl('../seg.ts', base), 'https://cdn.example.com/a/seg.ts');
    assert.equal(resolveUrl('/abs/seg.ts', base), 'https://cdn.example.com/abs/seg.ts');
    assert.equal(resolveUrl('seg.ts', base), 'https://cdn.example.com/a/b/seg.ts');
    assert.equal(resolveUrl('', base), null);
    assert.equal(resolveUrl('http://[invalid', base), null);
});

test('parseM3U8 解析 media playlist', () => {
    const segments = parseM3U8(MEDIA, 'https://cdn.example.com/hls/v/index.m3u8');
    assert.deepEqual(
        segments.map((s) => s.url),
        ['https://cdn.example.com/hls/v/seg0.ts', 'https://cdn.example.com/hls/v/seg1.ts']
    );
    assert.ok(segments.every((s) => s.isInit === false));
});

test('parseM3U8 多个 EXT-X-MAP 保持出现顺序', () => {
    const playlist = [
        '#EXTM3U',
        '#EXT-X-MAP:URI="init1.mp4"',
        '#EXTINF:4.0,',
        'a.m4s',
        '#EXT-X-DISCONTINUITY',
        '#EXT-X-MAP:URI="init2.mp4"',
        '#EXTINF:4.0,',
        'b.m4s'
    ].join('\n');

    const segments = parseM3U8(playlist, 'https://cdn.example.com/v/p.m3u8');
    assert.deepEqual(
        segments.map((s) => s.url),
        [
            'https://cdn.example.com/v/init1.mp4',
            'https://cdn.example.com/v/a.m4s',
            'https://cdn.example.com/v/init2.mp4',
            'https://cdn.example.com/v/b.m4s'
        ]
    );
});

test('parseM3U8 遇到加密流明确报错', () => {
    const encrypted = [
        '#EXTM3U',
        '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
        '#EXTINF:4.0,',
        'seg0.ts'
    ].join('\n');
    assert.throws(() => parseM3U8(encrypted, 'https://cdn.example.com/v/p.m3u8'), /加密流/);
});

test('parseM3U8 遇到 BYTERANGE 明确报错', () => {
    const byterange = [
        '#EXTM3U',
        '#EXTINF:4.0,',
        '#EXT-X-BYTERANGE:500000@0',
        'main.m4s'
    ].join('\n');
    assert.throws(() => parseM3U8(byterange, 'https://cdn.example.com/v/p.m3u8'), /BYTERANGE/);
});

test('parseM3U8 允许 METHOD=NONE', () => {
    const playlist = [
        '#EXTM3U',
        '#EXT-X-KEY:METHOD=NONE',
        '#EXTINF:4.0,',
        'seg0.ts'
    ].join('\n');
    assert.equal(parseM3U8(playlist, 'https://cdn.example.com/v/p.m3u8').length, 1);
});

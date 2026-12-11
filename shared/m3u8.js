// m3u8 解析：播放列表 → 分片（含 AES-128 密钥信息）、master 变体、时长、音轨判定
// 本模块是叶节点（不依赖其它 shared 模块），浏览器与 Node 都能直接用
(function (global) {
    'use strict';

    // 只用 WHATWG 解析器；不依赖 shared/url.js，保持叶节点
    function resolve(ref, base) {
        if (!ref || typeof ref !== 'string') return null;
        try {
            return new URL(ref.trim(), base).href;
        } catch {
            return null;
        }
    }

    function isMasterPlaylist(content) {
        return /^\s*#EXT-X-STREAM-INF:/m.test(content);
    }

    // 解析 #EXT-X-KEY：METHOD=NONE 返回 null；非 AES-128 / 非 identity KEYFORMAT 明确报错
    function parseKeyLine(line, baseUrl) {
        const method = (line.match(/METHOD=([^,\s]+)/i) || [])[1] || '';
        if (!method || /^NONE$/i.test(method)) return null;

        const keyFormat = (line.match(/KEYFORMAT="?([^",\s]+)"?/i) || [])[1];
        if (keyFormat && !/^identity$/i.test(keyFormat)) {
            throw new Error('该视频使用 DRM（非 identity KEYFORMAT），暂不支持');
        }
        if (!/^AES-128$/i.test(method)) {
            throw new Error(`暂不支持该加密方式（${method}）`);
        }

        const uriMatch = line.match(/URI="([^"]+)"/i) || line.match(/URI=([^,\s]+)/i);
        if (!uriMatch) throw new Error('加密清单缺少密钥地址');
        const uri = resolve(uriMatch[1], baseUrl);
        if (!uri) throw new Error('密钥地址无法解析');

        const ivMatch = line.match(/IV=0x([0-9a-f]+)/i);
        return { uri, ivHex: ivMatch ? padIvHex(ivMatch[1]) : null };
    }

    function padIvHex(hex) {
        return String(hex).toLowerCase().padStart(32, '0').slice(-32);
    }

    // 缺省 IV：媒体序列号作为 128 位大端整数
    function ivFromSequence(seq) {
        const hex = BigInt(seq).toString(16);
        return hex.padStart(32, '0').slice(-32);
    }

    function parseM3U8(content, baseUrl) {
        const lines = content.split('\n');
        const segments = [];

        // BYTERANGE 仍未实现：宁可明确报错，也不产出打不开的文件
        if (/#EXT-X-BYTERANGE:/i.test(content)) {
            throw new Error('该清单使用 EXT-X-BYTERANGE 分段，暂不支持');
        }

        let mediaSequence = 0;
        const seqMatch = content.match(/#EXT-X-MEDIA-SEQUENCE:\s*(\d+)/i);
        if (seqMatch) mediaSequence = Number(seqMatch[1]) || 0;

        let currentKey = null;   // { uri, ivHex } | null
        let mediaIndex = 0;      // 只数媒体分片，init 段不占序列号

        // 单趟扫描：EXT-X-MAP 按出现位置入队，多 init 时字节顺序才正确
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;

            if (line.startsWith('#EXT-X-KEY:')) {
                currentKey = parseKeyLine(line, baseUrl);
                continue;
            }

            if (line.startsWith('#EXT-X-MAP:')) {
                const mapMatch = line.match(/URI=["']?([^"'\s,]+)["']?/i);
                if (mapMatch) {
                    const initUrl = resolve(mapMatch[1], baseUrl);
                    // init 段本身不加密
                    if (initUrl) segments.push({ url: initUrl, isInit: true, keyUri: null, ivHex: null });
                }
                continue;
            }
            if (line.startsWith('#')) continue;

            // 分片行。master playlist 的变体行也长这样，调用方会先用 isMasterPlaylist 拦掉
            const segUrl = resolve(line, baseUrl);
            if (segUrl) {
                segments.push({
                    url: segUrl,
                    isInit: false,
                    keyUri: currentKey ? currentKey.uri : null,
                    ivHex: currentKey ? (currentKey.ivHex || ivFromSequence(mediaSequence + mediaIndex)) : null
                });
                mediaIndex++;
            }
        }

        // 兜底：清单里没有 #EXTINF 时，接受看起来像分片的行
        if (segments.length === 0) {
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (line && !line.startsWith('#') && /\.(ts|m4s)(\?|$)/i.test(line)) {
                    const segUrl = resolve(line, baseUrl);
                    if (segUrl) segments.push({ url: segUrl, isInit: false });
                }
            }
        }

        return segments;
    }

    // master playlist：选带宽最高的变体
    function resolveMasterPlaylist(content, baseUrl) {
        const lines = content.split('\n').map(l => l.trim()).filter(Boolean);
        const variants = [];
        let lastStreamInfo = null;

        for (const line of lines) {
            if (line.startsWith('#EXT-X-STREAM-INF:')) {
                lastStreamInfo = line;
            } else if (!line.startsWith('#') && lastStreamInfo) {
                const bandwidthMatch = lastStreamInfo.match(/BANDWIDTH=(\d+)/);
                const variantUrl = resolve(line, baseUrl);
                if (variantUrl) {
                    variants.push({
                        url: variantUrl,
                        bandwidth: bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0
                    });
                }
                lastStreamInfo = null;
            }
        }

        if (variants.length === 0) return null;
        variants.sort((a, b) => b.bandwidth - a.bandwidth);
        return variants[0].url;
    }

    // ---- 元信息（popup 校验用）----

    function formatDuration(sec) {
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = Math.floor(sec % 60);
        if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        return `${m}:${s.toString().padStart(2, '0')}`;
    }

    // 只算数值：展示用 formatDuration，匹配用这个，避免「解析展示串」的有损往返
    function parseDurationSeconds(lines) {
        let total = 0;
        for (const line of lines) {
            if (!line.startsWith('#EXTINF:')) continue;
            const m = line.match(/#EXTINF:([\d.]+)/);
            if (m) total += parseFloat(m[1]) || 0;
        }
        return total;
    }

    function collectVariantUrls(lines, base) {
        const urls = [];
        for (let i = 0; i < lines.length; i++) {
            if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
            for (let j = i + 1; j < lines.length; j++) {
                const line = lines[j];
                if (!line || line.startsWith('#')) continue;
                const abs = resolve(line, base);
                if (abs) urls.push(abs);
                break;
            }
        }
        return urls;
    }

    function collectAudioUrls(lines, base) {
        const urls = [];
        for (const line of lines) {
            if (!line.startsWith('#EXT-X-MEDIA:') || !/TYPE=AUDIO/i.test(line)) continue;
            const m = line.match(/URI="([^"]+)"/) || line.match(/URI=([^,\s]+)/);
            if (!m) continue;
            const abs = resolve(m[1], base);
            if (abs) urls.push(abs);
        }
        return urls;
    }

    // 内容侧判断音轨清单：init 段或首个分片是 .aac/.m4a/.mp3
    function detectAudioOnly(lines, base) {
        for (const line of lines) {
            if (!line.startsWith('#EXT-X-MAP:')) continue;
            const m = line.match(/URI="?([^"\s,]+)"?/);
            if (m && /\.(aac|m4a|mp3)(\?|$)/i.test(m[1])) return true;
        }
        for (const line of lines) {
            if (!line || line.startsWith('#')) continue;
            return /\.(aac|m4a|mp3)(\?|$)/i.test(line);
        }
        return false;
    }

    global.FreeDlM3u8 = {
        isMasterPlaylist,
        parseKeyLine,
        padIvHex,
        ivFromSequence,
        parseM3U8,
        resolveMasterPlaylist,
        formatDuration,
        parseDurationSeconds,
        collectVariantUrls,
        collectAudioUrls,
        detectAudioOnly
    };
})(globalThis);

if (typeof module === 'object' && module.exports) module.exports = globalThis.FreeDlM3u8;

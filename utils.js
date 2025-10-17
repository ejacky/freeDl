// utils.js - 工具函数集合

/**
 * 检查URL是否为m3u8格式
 * @param {string} url - 要检查的URL
 * @returns {boolean} - 是否为m3u8 URL
 */
function isM3u8Url(url) {
    if (!url || typeof url !== 'string') return false;

    // 检查是否包含.m3u8
    if (url.includes('.m3u8')) return true;

    // 检查是否是HLS流URL
    if (url.includes('m3u8') || url.includes('hls')) return true;

    // 检查常见的流媒体URL模式
    const hlsPatterns = [
        /\.m3u8(\?|$)/i,
        /\/playlist\.m3u8/i,
        /\/index\.m3u8/i,
        /\/master\.m3u8/i,
        /\/stream\.m3u8/i,
        /\/hls\//i,
        /\/stream\//i,
        /\/playlist\//i,
        /\/manifest(\?|$)/i,
        /\/master(\?|$)/i,
        /\/index(\?|$)/i,
        /\/playlist(\?|$)/i,
        /\/stream(\?|$)/i,
        /\/hls-manifest/i,
        /\/manifest-hls/i,
        /\/video\/.*\/manifest/i,
        /\/vod\/.*\.m3u8/i,
        /\/live\/.*\.m3u8/i,
        /\/streaming\/.*\.m3u8/i,
        /\/media\/.*\.m3u8/i,
        /\/content\/.*\.m3u8/i,
        /\/video\/.*\.m3u8/i,
        /\/videos\/.*\.m3u8/i,
        /\/clip\//i,
        /\/segment\//i,
        /\/chunks\//i,
        /\/fragments\//i,
        /\/ts\//i,
        /\.ts\?.*m3u8/i,
        /\/playlist.*\.m3u8/i,
        /\/index.*\.m3u8/i,
        /\/master.*\.m3u8/i,
        /\/stream.*\.m3u8/i,
        /\/hls.*\.m3u8/i
    ];

    return hlsPatterns.some(pattern => pattern.test(url));
}

/**
 * 从文本中提取URL
 * @param {string} text - 要提取URL的文本
 * @returns {string[]} - 提取的URL数组
 */
function extractUrlsFromText(text) {
    // 更全面的URL匹配模式（包括m3u8相关的各种格式）
    const urlPatterns = [
        // 标准m3u8 URL
        /https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/[^\s"'<>]*\.m3u8[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/[^\s"'<>]*\/[^\s"'<>]*\.m3u8[^\s"'<>]*/gi,

        // HLS流URL模式
        /https?:\/\/[^\s"'<>]*\/hls\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/stream\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/playlist\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/manifest[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/master[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/index[^\s"'<>]*/gi,

        // 更长的路径模式
        /https?:\/\/[^\s"'<>]*\/[^\s"'<>]*\/[^\s"'<>]*\/[^\s"'<>]*\.m3u8[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/[^\s"'<>]*\/[^\s"'<>]*\/[^\s"'<>]*\/[^\s"'<>]*\.m3u8[^\s"'<>]*/gi,

        // 包含查询参数的m3u8
        /https?:\/\/[^\s"'<>]*\.m3u8\?[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/[^\s"'<>]*\.m3u8\?[^\s"'<>]*/gi,

        // 常见的流媒体路径
        /https?:\/\/[^\s"'<>]*\/vod\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/live\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/streaming\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/media\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/content\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/video\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/videos\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/clip\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/segment\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/chunks\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/fragments\/[^\s"'<>]*/gi,
        /https?:\/\/[^\s"'<>]*\/ts\/[^\s"'<>]*/gi
    ];

    const urls = [];
    for (const pattern of urlPatterns) {
        const matches = text.match(pattern) || [];
        urls.push(...matches);
    }

    // 过滤出真正的m3u8 URL
    return [...new Set(urls)].filter(url => isM3u8Url(url));
}

/**
 * 格式化时长
 * @param {number} seconds - 秒数
 * @returns {string|null} - 格式化后的时长字符串
 */
function formatDuration(seconds) {
    if (seconds < 1) return null;

    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);

    if (hours > 0) {
        return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    } else if (minutes > 0) {
        return `${minutes}:${secs.toString().padStart(2, '0')}`;
    } else {
        return `${secs}秒`;
    }
}

/**
 * 清理文件名，移除非法字符
 * @param {string} name - 原始文件名
 * @returns {string} - 清理后的文件名
 */
function sanitizeFileName(name) {
    return name.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * 截断URL显示
 * @param {string} url - 要截断的URL
 * @param {number} maxLength - 最大长度
 * @returns {string} - 截断后的URL
 */
function truncateUrl(url, maxLength) {
    if (url.length <= maxLength) return url;
    return url.substring(0, maxLength - 3) + '...';
}

/**
 * 创建Blob URL
 * @param {Blob} blob - Blob对象
 * @returns {Promise<string>} - Blob URL
 */
function createBlobUrl(blob) {
    return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = function (e) {
            resolve(e.target.result);
        };
        reader.readAsDataURL(blob);
    });
}

/**
 * 解析M3U8内容并提取片段URL
 * @param {string} content - M3U8文件内容
 * @param {string} baseUrl - 基础URL
 * @returns {string[]} - 片段URL数组
 */
function parseM3U8(content, baseUrl) {
    const lines = content.split('\n');
    const segments = [];
    let basePath = baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1);

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();

        if (line.startsWith('#EXTINF:')) {
            const nextLine = lines[i + 1];
            if (nextLine && !nextLine.startsWith('#')) {
                let segmentUrl = nextLine.trim();

                if (!segmentUrl.startsWith('http')) {
                    if (segmentUrl.startsWith('/')) {
                        const baseUrlObj = new URL(baseUrl);
                        segmentUrl = baseUrlObj.origin + segmentUrl;
                    } else {
                        segmentUrl = basePath + segmentUrl;
                    }
                }

                segments.push(segmentUrl);
            }
        }
    }

    return segments;
}

/**
 * 验证M3U8 URL并获取时长
 * @param {string} url - M3U8 URL
 * @returns {Promise<{isValid: boolean, duration: string|null}>} - 验证结果和时长
 */
async function validateM3u8UrlAndGetDuration(url) {
    try {
        console.log('验证m3u8 URL并获取时长:', url);

        const response = await fetch(url, {
            method: 'GET',
            mode: 'cors',
            credentials: 'omit',
            redirect: 'follow'
        });

        if (!response.ok) {
            console.warn('m3u8 URL验证失败 - HTTP错误:', url, response.status);
            return { isValid: false, duration: null };
        }

        const content = await response.text();

        // 检查是否包含有效的m3u8内容
        if (!content || content.trim().length === 0) {
            console.warn('m3u8 URL验证失败 - 内容为空:', url);
            return { isValid: false, duration: null };
        }

        // 检查是否包含m3u8格式的关键标识
        const m3u8Markers = [
            '#EXTM3U',
            '#EXTINF:',
            '#EXT-X-STREAM-INF:',
            '#EXT-X-TARGETDURATION:',
            '#EXT-X-MEDIA-SEQUENCE:'
        ];

        const hasValidMarker = m3u8Markers.some(marker => content.includes(marker));
        if (!hasValidMarker) {
            console.warn('m3u8 URL验证失败 - 不包含有效的m3u8标记:', url);
            return { isValid: false, duration: null };
        }

        // 检查是否包含媒体片段链接
        const lines = content.split('\n').map(line => line.trim()).filter(line => line);
        const hasMediaSegments = lines.some(line =>
            !line.startsWith('#') &&
            (line.endsWith('.ts') || line.includes('.ts?') || line.includes('segment'))
        );

        if (!hasMediaSegments) {
            // 可能是主播放列表，检查是否包含子播放列表
            const hasVariantStream = lines.some(line =>
                line.includes('#EXT-X-STREAM-INF:') ||
                (line.includes('.m3u8') && !line.startsWith('#'))
            );

            if (!hasVariantStream) {
                console.warn('m3u8 URL验证失败 - 不包含媒体片段或子播放列表:', url);
                return { isValid: false, duration: null };
            }
        }

        // 计算时长（仅适用于m3u8格式）
        let duration = null;
        if (url.includes('.m3u8')) {
            let totalDuration = 0;

            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];

                // 检查 #EXTINF 标签
                if (line.startsWith('#EXTINF:')) {
                    const durationMatch = line.match(/#EXTINF:([\d.]+)/);
                    if (durationMatch) {
                        const segmentDuration = parseFloat(durationMatch[1]);
                        if (!isNaN(segmentDuration)) {
                            totalDuration += segmentDuration;
                        }
                    }
                }

                // 检查 #EXT-X-TARGETDURATION
                if (line.startsWith('#EXT-X-TARGETDURATION:')) {
                    const targetDurationMatch = line.match(/#EXT-X-TARGETDURATION:([\d.]+)/);
                    if (targetDurationMatch) {
                        const targetDuration = parseFloat(targetDurationMatch[1]);
                        if (!isNaN(targetDuration) && totalDuration === 0) {
                            // 如果没有找到EXTINF，使用targetduration作为估算
                            const segmentCount = lines.filter(l => !l.startsWith('#') && l.length > 0).length;
                            totalDuration = targetDuration * segmentCount;
                        }
                    }
                }
            }

            if (totalDuration > 0) {
                duration = formatDuration(totalDuration);
            }
        }

        console.log(`m3u8 URL验证成功: ${url}, 时长: ${duration || '未知'}`);
        return { isValid: true, duration: duration };

    } catch (error) {
        console.warn('m3u8 URL验证出错:', url, error.message);
        return { isValid: false, duration: null };
    }
}

/**
 * 检查全局变量中的URL
 * @returns {string[]} - 找到的URL数组
 */
function checkGlobalVariables() {
    const urls = [];

    try {
        // 检查常见的全局变量名
        const globalVarNames = [
            'videoUrl', 'video_url', 'streamUrl', 'stream_url', 'm3u8Url', 'm3u8_url',
            'hlsUrl', 'hls_url', 'playlistUrl', 'playlist_url', 'sourceUrl', 'source_url',
            'mediaUrl', 'media_url', 'streamSource', 'stream_source', 'videoSource', 'video_source',
            'url', 'src', 'source', 'stream', 'video', 'playlist', 'hls', 'm3u8'
        ];

        for (const varName of globalVarNames) {
            try {
                const value = window[varName];
                if (value && typeof value === 'string' && isM3u8Url(value)) {
                    urls.push(value);
                } else if (value && typeof value === 'object') {
                    // 如果是对象，检查其属性
                    const objUrls = findUrlsInObject(value);
                    urls.push(...objUrls);
                }
            } catch (e) {
                // 忽略访问错误
            }
        }
    } catch (e) {
        console.log('检查全局变量时出错:', e);
    }

    return urls;
}

/**
 * 在对象中递归查找URL
 * @param {object} obj - 要搜索的对象
 * @param {number} depth - 递归深度
 * @returns {string[]} - 找到的URL数组
 */
function findUrlsInObject(obj, depth = 0) {
    const urls = [];

    if (depth > 3) return urls; // 防止深度递归

    try {
        if (obj && typeof obj === 'object') {
            for (const key in obj) {
                if (obj.hasOwnProperty(key)) {
                    const value = obj[key];
                    if (typeof value === 'string' && isM3u8Url(value)) {
                        urls.push(value);
                    } else if (typeof value === 'object' && value !== null) {
                        urls.push(...findUrlsInObject(value, depth + 1));
                    }
                }
            }
        }
    } catch (e) {
        // 忽略访问错误
    }

    return urls;
}

/**
 * 检查存储中的URL
 * @returns {string[]} - 找到的URL数组
 */
function checkStorageForUrls() {
    const urls = [];

    try {
        // 检查localStorage
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            const value = localStorage.getItem(key);
            if (value && isM3u8Url(value)) {
                urls.push(value);
            }
        }
        
        // 检查sessionStorage
        for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i);
            const value = sessionStorage.getItem(key);
            if (value && isM3u8Url(value)) {
                urls.push(value);
            }
        }
    } catch (e) {
        console.log('检查存储时出错:', e);
    }

    return urls;
}

// 导出函数供其他模块使用
if (typeof module !== 'undefined' && module.exports) {
    // Node.js环境
    module.exports = {
        isM3u8Url,
        extractUrlsFromText,
        formatDuration,
        sanitizeFileName,
        truncateUrl,
        createBlobUrl,
        parseM3U8,
        validateM3u8UrlAndGetDuration,
        checkGlobalVariables,
        findUrlsInObject,
        checkStorageForUrls
    };
} else {
    // 浏览器环境 - 将函数挂载到全局对象
    window.VideoDownloaderUtils = {
        isM3u8Url,
        extractUrlsFromText,
        formatDuration,
        sanitizeFileName,
        truncateUrl,
        createBlobUrl,
        parseM3U8,
        validateM3u8UrlAndGetDuration,
        checkGlobalVariables,
        findUrlsInObject,
        checkStorageForUrls
    };
}
// 存储键的唯一来源：background 与 popup 都从这里取，避免改名时漏改一处
// 项目未发布、无历史数据，因此不做任何迁移
(function (global) {
    'use strict';

    const KEYS = {
        VIDEOS: 'videos',        // storage.session：检测结果（按标签页）
        QUEUE: 'queue',          // storage.session：下载队列
        THUMBS: 'thumbs',        // storage.session：缩略图缓存
        HISTORY: 'history',      // storage.local：下载历史
        LAST_ERROR: 'lastError'  // storage.session：最近一次错误提示
    };

    global.FreeDlKeys = KEYS;
})(globalThis);

if (typeof module === 'object' && module.exports) module.exports = globalThis.FreeDlKeys;

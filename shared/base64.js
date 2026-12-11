// base64 编解码：SW / content script / offscreen 三处共用
// 二进制只能以文本跨上下文传递，base64 约 +33%，远低于数字数组的 +357%
(function (global) {
    'use strict';

    function bytesToBase64(bytes) {
        const CHUNK = 0x8000;
        let binary = '';
        for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
        }
        return btoa(binary);
    }

    function base64ToBytes(base64) {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    global.FreeDlBase64 = { bytesToBase64, base64ToBytes };
})(globalThis);

if (typeof module === 'object' && module.exports) module.exports = globalThis.FreeDlBase64;

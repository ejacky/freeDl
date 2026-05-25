// content.js - 内容脚本，被动响应 popup 查询
const DEBUG = false;
const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

(function () {
    'use strict';

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message.action === 'ping') {
            sendResponse({ ok: true });
            return true;
        }
        if (message.action === 'detectVideo') {
            detectVideoUrls()
                .then(result => sendResponse(result))
                .catch(error => sendResponse({ success: false, error: error.message }));
            return true;
        }
    });

    async function detectVideoUrls() {
        const urls = await getUrlsFromBackground();
        return { success: true, videos: urls, count: urls.length };
    }

    function getUrlsFromBackground() {
        return new Promise(resolve => {
            chrome.runtime.sendMessage({ action: 'getDetectedUrls' }, response => {
                resolve(response?.success ? response.urls : []);
            });
        });
    }

    log('content.js loaded');
})();

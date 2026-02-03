document.addEventListener('DOMContentLoaded', async function () {
    const statusDiv = document.getElementById('status');
    const videoInfoDiv = document.getElementById('videoInfo');
    const videoUrlDiv = document.getElementById('videoUrl');
    const downloadBtn = document.getElementById('downloadBtn');
    const progressContainer = document.getElementById('progressContainer');
    const progressFill = document.getElementById('progressFill');
    const progressText = document.getElementById('progressText');
    const manualDetectLink = document.getElementById('manualDetectLink');
    const serverUrlInput = document.getElementById('serverUrl');
    const downloadPathInput = document.getElementById('downloadPath');
    const manualDetectBtn = document.getElementById('manualDetectBtn');

    let currentVideoUrl = null;
    let downloadProgress = null;
    let progressPort = null;

    // 连接进度端口
    connectProgressPort();

    // 检测当前页面的视频
    await detectVideo();

    // 绑定事件（改为绑定页脚链接）
    downloadBtn.addEventListener('click', startDownload);
    manualDetectLink.addEventListener('click', manualDetect);
    // 移除与设置相关的事件绑定（serverUrlInput/downloadPathInput）
    serverUrlInput.addEventListener('change', saveSettings);
    downloadPathInput.addEventListener('change', saveSettings);

    // 取消设置功能：将相关函数置空（如仍有引用可安全无效化）
    async function loadSettings() {}
    async function saveSettings() {}

    function connectProgressPort() {
        try {
            progressPort = chrome.runtime.connect({ name: 'downloadProgress' });
            progressPort.onMessage.addListener((message) => {
                if (message.type === 'progress') {
                    const percentage = message.percentage || 0;
                    const text = message.message || `下载中... ${percentage}% (${message.current || 0}/${message.total || 0})`;
                    updateProgress(percentage, text);
                } else if (message.type === 'error') {
                    showStatus('下载失败: ' + message.error, 'error');
                    downloadBtn.disabled = false;
                    progressContainer.classList.add('hidden');
                }
            });
            progressPort.onDisconnect.addListener(() => {
                progressPort = null;
            });
        } catch (e) {
            console.error('Failed to connect progress port:', e);
        }
    }

    // 检测当前页面的视频
    async function detectVideo() {
        try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

            if (tab.url.includes('mgtv.com') || tab.url.includes('youku.com')) {
                showStatus('检测到视频网站，正在检测视频...', 'info');

                try {
                    let results = await chrome.tabs.sendMessage(tab.id, { action: 'getVideoUrls' });
                    if (results && results.videos) {
                        await showAllVideoUrls(results.videos);
                        showStatus('检测到 ' + results.videos.length + ' 个视频', 'success');
                        return;
                    }
                } catch (e) {
                    showStatus('需要刷新页面以检测视频', 'warning');
                    await showAllVideoUrls([]);
                    return;
                }
            }

            const response = await chrome.runtime.sendMessage({ action: 'getDetectedUrls' });
            if (response && response.urls && response.urls.length > 0) {
                await showAllVideoUrls(response.urls);
                showStatus('检测到 ' + response.urls.length + ' 个 M3U8 文件', 'success');
            } else {
                await showAllVideoUrls([]);
                showStatus('未检测到视频', 'warning');
            }
        } catch (error) {
            console.error('检测视频失败:', error);
            await showAllVideoUrls([]);
            showStatus('检测视频失败: ' + error.message, 'error');
        }
    }

    // 开始下载
    async function startDownload() {
        const selectedVideo = getSelectedVideo();
        const videoName = getVideoName();
        if (!selectedVideo) {
            showStatus('请选择要下载的视频', 'error');
            return;
        }

        const url = typeof selectedVideo === 'object' ? selectedVideo.url : selectedVideo;
        const name = videoName.trim() || 'video';

        downloadBtn.disabled = true;
        progressContainer.classList.remove('hidden');

        try {
            showStatus('正在处理下载...', 'info');
            await chrome.runtime.sendMessage({
                action: 'downloadM3U8',
                m3u8Url: url,
                videoName: name
            });
        } catch (error) {
            showStatus('下载失败: ' + error.message, 'error');
            downloadBtn.disabled = false;
            progressContainer.classList.add('hidden');
        }
    }

    // 手动检测
    async function manualDetect() {
        manualDetectBtn.textContent = '检测中...';
        manualDetectBtn.disabled = true;
        showStatus('正在手动检测视频...', 'info');

        try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            await chrome.tabs.sendMessage(tab.id, {
                action: 'manualDetectVideos',
                detectStreamUrl: detectStreamUrl
            });

            setTimeout(async () => {
                await detectVideo();
                manualDetectBtn.textContent = '手动检测';
                manualDetectBtn.disabled = false;
            }, 2000);

        } catch (error) {
            showStatus('手动检测失败: ' + error.message, 'error');
            manualDetectBtn.textContent = '手动检测';
            manualDetectBtn.disabled = false;
        }
    }

    // 更新状态
    function showStatus(text, type = 'info') {
        statusDiv.textContent = text;
        statusDiv.className = `status ${type}`;
    }

    // 更新进度
    function updateProgress(percentage, text) {
        downloadBtn.textContent = '下载中...';
        const progressBar = progressContainer.querySelector('.progress-bar');
        if (!progressBar) {
            const bar = document.createElement('div');
            bar.className = 'progress-bar';
            const fill = document.createElement('div');
            fill.className = 'progress-fill';
            bar.appendChild(fill);
            progressContainer.appendChild(bar);
        }

        const fill = progressContainer.querySelector('.progress-fill');
        if (fill) {
            fill.style.width = percentage + '%';
        }
        const textEl = progressContainer.querySelector('.progress-text');
        if (textEl) {
            textEl.textContent = text;
        }
    }

    // 获取选中的视频
    function getSelectedVideo() {
        const radioButtons = document.querySelectorAll('input[name="videoUrl"]:checked');
        if (radioButtons.length > 0) {
            const selectedItem = radioButtons[0].closest('.url-item');
            if (selectedItem) {
                const url = selectedItem.dataset.url;
                const duration = selectedItem.dataset.duration;
                return { url, duration };
            }
        }
        return currentVideoUrl;
    }

    // 获取要显示的标题
    function getVideoName() {
        const videoTitle = document.getElementById('videoTitle');
        if (videoTitle && videoTitle.value.trim()) {
            return videoTitle.value.trim();
        }

        const [tab] = document.querySelector('.url-item input:checked')?.closest('.url-item')?.querySelector('.url-title')?.textContent
        return tab || 'video';
    }

    async function detectStreamUrl() {
        return new Promise((resolve) => {
            const tabs = chrome.tabs.query({ active: true, currentWindow: true });
            tabs.then((tabs) => {
                if (tabs && tabs.length > 0) {
                    const tab = tabs[0];
                    chrome.tabs.sendMessage(tab.id, { action: 'getStreamUrl' }, (response) => {
                        resolve(response ? response.streamUrl : null);
                    });
                } else {
                    resolve(null);
                }
            });
        });
    }

    // 监听来自后台脚本的消息
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message.action === 'downloadProgress') {
            const progress = message.progress;
            updateProgress(progress.percentage, progress.text);
        } else if (message.action === 'downloadComplete') {
            showStatus('下载完成！', 'success');
            downloadBtn.disabled = false;
        } else if (message.action === 'downloadError') {
            showStatus('下载失败: ' + message.error, 'error');
            downloadBtn.disabled = false;
        } else if (message.action === 'handleLargeDownload') {
            // Handle large downloads that exceed browser limits
            handleLargeFileDownload(message.dataUrl, message.filename);
            sendResponse({ received: true });
        }
    });

    // 添加一个新函数来显示所有视频URL
    function showAllVideoUrls(videoUrls) {
        const videoUrlContainer = videoUrlDiv;
        videoUrlContainer.innerHTML = '';

        // 计数显示
        const countEl = document.getElementById('videoCountText');
        if (countEl) countEl.textContent = `共 ${videoUrls.length} 条`;

        if (videoUrls.length === 0) {
            videoUrlContainer.textContent = '未检测到视频链接';
            return;
        }

        // 默认选中第一个 m3u8，否则选第一个
        let defaultIndex = videoUrls.findIndex(v => {
            const u = typeof v === 'object' ? v.url : v;
            return u && u.includes('.m3u8');
        });
        if (defaultIndex < 0) defaultIndex = 0;

        const urlList = document.createElement('div');
        urlList.className = 'url-list';

        videoUrls.forEach((video, index) => {
            const url = typeof video === 'object' ? video.url : video;
            const duration = typeof video === 'object' ? video.duration : null;

            const urlItem = document.createElement('div');
            urlItem.className = 'url-item';
            urlItem.dataset.url = url;

            const urlNumber = document.createElement('span');
            urlNumber.className = 'url-number';
            urlNumber.textContent = (index + 1) + '. ';

            const urlText = document.createElement('div');
            urlText.className = 'url-text';

            const urlRadio = document.createElement('input');
            urlRadio.type = 'radio';
            urlRadio.name = 'videoUrl';
            urlRadio.id = 'video-url-' + index;
            if (index === defaultIndex) urlRadio.checked = true;
            urlRadio.value = url;

            const urlLabel = document.createElement('label');
            urlLabel.htmlFor = urlRadio.id;
            urlLabel.className = 'url-label';

            const urlTitle = document.createElement('div');
            urlTitle.className = 'url-title';
            const urlType = document.createElement('span');
            urlType.className = 'url-type';
            urlType.textContent = ' ';
            urlTitle.appendChild(urlType);

            const urlValue = document.createElement('div');
            urlValue.className = 'url-value';
            urlValue.textContent = truncateUrl(url, 80);
            urlValue.title = url;

            urlLabel.appendChild(urlTitle);
            urlLabel.appendChild(urlValue);

            const durationEl = document.createElement('div');
            durationEl.className = 'url-duration';
            durationEl.textContent = duration ? `时长: ${duration}` : '';

            const urlActions = document.createElement('div');
            urlActions.className = 'url-actions';

            const copyBtn = document.createElement('button');
            copyBtn.className = 'url-copy-btn';
            copyBtn.textContent = '复制';
            const openBtn = document.createElement('button');
            openBtn.className = 'url-open-btn';
            openBtn.textContent = '打开';

            urlActions.appendChild(copyBtn);
            urlActions.appendChild(openBtn);

            urlText.appendChild(urlRadio);
            urlText.appendChild(urlLabel);
            urlText.appendChild(durationEl);

            urlItem.appendChild(urlNumber);
            urlItem.appendChild(urlText);
            urlItem.appendChild(urlActions);

            urlList.appendChild(urlItem);

            // 添加点击行选中功能
            urlItem.addEventListener('click', (e) => {
                if (e.target.classList.contains('url-copy-btn') || e.target.classList.contains('url-open-btn')) return;
                const radio = urlItem.querySelector('input[type="radio"]');
                if (radio) radio.checked = true;
            });

            // 样式更新
            urlType.textContent = url.includes('.m3u8') ? 'm3u8' : '其他';
            durationEl.textContent = duration ? `时长: ${duration}` : '';

            copyBtn.onclick = async () => {
                try {
                    await navigator.clipboard.writeText(url);
                    showStatus('链接已复制', 'success');
                } catch (e) {
                    showStatus('复制失败，请手动复制', 'error');
                }
            };
            openBtn.onclick = () => {
                try {
                    chrome.tabs.create({ url, active: false });
                } catch (e) {
                    showStatus('无法打开新标签', 'error');
                }
            };
        });
    }

});



// 辅助函数：截断URL
function truncateUrl(url, maxLength) {
    if (url.length <= maxLength) return url;
    return url.substring(0, maxLength - 3) + '...';
}




// Helper function to handle large file downloads
async function handleLargeFileDownload(dataUrl, filename) {
    function sanitizeFileName(name) {
        return name.replace(/[\\\/:*?"\<\>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
    }

    try {
        showStatus('正在处理大文件下载...', 'info');

        // Create a download link element
        const downloadLink = document.createElement('a');
        downloadLink.href = dataUrl;
        downloadLink.download = sanitizeFileName(filename);
        downloadLink.style.display = 'none';

        // Append to body, click, and remove
        document.body.appendChild(downloadLink);
        downloadLink.click();
        document.body.removeChild(downloadLink);

        showStatus('下载已开始！', 'success');
    } catch (error) {
        console.error('Large file download error:', error);
        showStatus('大文件下载失败: ' + error.message, 'error');
    }
}
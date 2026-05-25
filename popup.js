// popup.js
const DEBUG = false;
const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

const URL_STORAGE_KEY = 'detectedUrls';

document.addEventListener('DOMContentLoaded', async () => {
    const statusDiv = document.getElementById('status');
    const videoInfoDiv = document.getElementById('videoInfo');
    const videoListDiv = document.getElementById('videoList');
    const downloadBtn = document.getElementById('downloadBtn');
    const progressContainer = document.getElementById('progressContainer');
    const progressFill = document.getElementById('progressFill');
    const progressText = document.getElementById('progressText');

    let currentVideoUrl = null;
    let isDownloading = false;
    let progressPort = null;

    connectProgressPort();
    await detectVideo();

    downloadBtn.addEventListener('click', startDownload);
    document.getElementById('refreshLink').addEventListener('click', (e) => {
        e.preventDefault();
        detectVideo();
    });

    // ========== Progress Port ==========
    function connectProgressPort() {
        try {
            progressPort = chrome.runtime.connect({ name: 'downloadProgress' });
            progressPort.onMessage.addListener((msg) => {
                if (msg.type === 'progress') {
                    const pct = msg.percentage || 0;
                    updateProgress(pct, msg.message || `下载中... ${pct}%`);
                    isDownloading = pct < 100;
                    if (pct >= 100) {
                        setTimeout(() => { isDownloading = false; }, 3000);
                    }
                } else if (msg.type === 'error') {
                    showStatus('下载失败: ' + msg.error, 'error');
                    downloadBtn.disabled = false;
                    isDownloading = false;
                    progressContainer.classList.add('hidden');
                }
            });
            progressPort.onDisconnect.addListener(() => {
                progressPort = null;
                setTimeout(() => { if (!progressPort) connectProgressPort(); }, 1000);
            });
        } catch (e) {
            warn('Progress port connect failed:', e);
        }

        chrome.runtime.sendMessage({ action: 'checkDownloadStatus' }, (res) => {
            if (res?.isDownloading) {
                showStatus('检测到正在进行的下载，请稍候', 'info');
                isDownloading = true;
            }
        });
    }

    // ========== Video Detection ==========
    async function detectVideo() {
        showStatus('正在检测页面中的视频...', 'info');
        try {
            const tab = await getActiveTab();
            const cached = await getCachedUrls(tab.id);

            if (cached.length > 0) {
                const videos = await validateUrls(cached);
                processResult(videos);
                return;
            }

            await ensureContentScript(tab.id);
            const response = await chrome.tabs.sendMessage(tab.id, { action: 'detectVideo' });
            if (response?.success && Array.isArray(response.videos)) {
                const videos = await validateUrls(response.videos);
                processResult(videos);
            } else {
                showStatus('未检测到视频链接', 'error');
            }
        } catch (e) {
            showStatus('检测视频失败: ' + e.message, 'error');
        }
    }

    async function getActiveTab() {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tabs[0]?.id) throw new Error('未找到活动标签页');
        return tabs[0];
    }

    async function getCachedUrls(tabId) {
        try {
            const data = await chrome.storage.session.get(URL_STORAGE_KEY);
            return data[URL_STORAGE_KEY]?.[tabId] || [];
        } catch {
            return [];
        }
    }

    async function ensureContentScript(tabId) {
        try {
            await chrome.tabs.sendMessage(tabId, { action: 'ping' });
        } catch {
            await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
        }
    }

    // ========== URL Validation ==========
    async function validateUrls(urls) {
        const unique = [...new Set(urls)];
        const results = [];
        for (const url of unique) {
            const info = await validateM3u8(url);
            if (info.valid) {
                results.push({
                    url,
                    duration: info.duration || (info.isMaster ? '主播放列表' : '未知'),
                    isMaster: info.isMaster,
                    variantNames: info.variantNames
                });
            }
        }

        // 合并主播放列表与其子流：若子流已在列表中，隐藏主播放列表
        const masters = results.filter(r => r.isMaster);
        const streams = results.filter(r => !r.isMaster);

        for (const master of masters) {
            const matched = streams.some(s => {
                const base = s.url.split('/').pop();
                return master.variantNames.includes(base);
            });
            // 有匹配子流 → 移除主播放列表（子流有时长更实用）
            if (matched) {
                const idx = results.indexOf(master);
                if (idx >= 0) results.splice(idx, 1);
            }
        }

        return results;
    }

    async function validateM3u8(url) {
        try {
            const res = await fetch(url, { method: 'GET', credentials: 'omit', redirect: 'follow' });
            if (!res.ok) return { valid: false };
            const text = await res.text();
            if (!text.includes('#EXTM3U')) return { valid: false };

            const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
            const hasSegments = lines.some(l => !l.startsWith('#') && l.includes('.ts'));
            const hasVariants = lines.some(l => l.includes('#EXT-X-STREAM-INF:') || (l.includes('.m3u8') && !l.startsWith('#')));
            if (!hasSegments && !hasVariants) return { valid: false };

            // 主播放列表：只有子流引用，没有直接 ts 分段
            const isMaster = hasVariants && !hasSegments;
            // 提取主播放列表中引用的子流文件名（用于后续分组匹配）
            const variantNames = isMaster ? lines
                .filter(l => !l.startsWith('#') && l.includes('.m3u8'))
                .map(l => l.split('/').pop()) : [];

            const duration = parseDuration(lines);
            return { valid: true, duration, isMaster, variantNames };
        } catch {
            return { valid: false };
        }
    }

    function parseDuration(lines) {
        let total = 0;
        for (const line of lines) {
            if (line.startsWith('#EXTINF:')) {
                const m = line.match(/#EXTINF:([\d.]+)/);
                if (m) total += parseFloat(m[1]) || 0;
            }
        }
        return total > 0 ? formatDuration(total) : null;
    }

    function formatDuration(sec) {
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = Math.floor(sec % 60);
        if (h > 0) return `${h}:${m.toString().padStart(2,'0')}:${s.toString().padStart(2,'0')}`;
        return `${m}:${s.toString().padStart(2,'0')}`;
    }

    // ========== UI Update ==========
    function processResult(videos) {
        if (videos.length === 0) {
            showStatus('未检测到有效的视频链接', 'error');
            return;
        }

        showAllVideos(videos);

        const preferred = videos.find(v => v.url.includes('.m3u8')) || videos[0];
        currentVideoUrl = preferred.url;
        showStatus('找到视频链接！', 'success');
        downloadBtn.disabled = false;
    }

    function showAllVideos(videos) {
        videoListDiv.innerHTML = '';
        document.getElementById('videoCountText').textContent = `共 ${videos.length} 条`;

        const list = document.createElement('div');
        list.className = 'url-list';

        videos.forEach((video, index) => {
            const item = document.createElement('div');
            item.className = 'url-item' + (index === 0 ? ' selected' : '');
            item.dataset.url = video.url;
            item.innerHTML = `
                <span class="url-number">${index + 1}.</span>
                <div class="url-text-container" style="flex:1">
                    <div class="url-text">${truncateUrl(video.url, 60)}</div>
                    ${video.duration !== '未知' ? `<div class="video-duration">时长: ${video.duration}</div>` : ''}
                </div>
                <span class="url-type">${video.url.includes('.m3u8') ? 'm3u8' : '其他'}</span>
            `;
            item.addEventListener('click', () => {
                currentVideoUrl = video.url;
                list.querySelectorAll('.url-item').forEach(el => el.classList.remove('selected'));
                item.classList.add('selected');
                showStatus(`已选择视频 #${index + 1}${video.duration !== '未知' ? ` (${video.duration})` : ''}`, 'success');
            });
            list.appendChild(item);
        });

        videoInfoDiv.classList.remove('hidden');
        videoInfoDiv.appendChild(list);
    }

    function showStatus(msg, type) {
        statusDiv.textContent = msg;
        statusDiv.className = `status ${type}`;
        statusDiv.classList.remove('hidden');
    }

    function updateProgress(pct, text) {
        if (!isDownloading || pct < 0 || pct > 100) return;
        progressFill.style.width = `${pct}%`;
        progressText.textContent = text;
        document.getElementById('progressPercentage').textContent = `${Math.round(pct)}%`;
        if (pct === 100) {
            showStatus('下载完成！', 'success');
            downloadBtn.disabled = false;
            isDownloading = false;
            setTimeout(() => progressContainer.classList.add('hidden'), 3000);
        }
    }

    // ========== Download ==========
    async function startDownload() {
        if (!currentVideoUrl) {
            showStatus('没有可下载的视频链接', 'error');
            return;
        }
        if (isDownloading) {
            showStatus('当前已有下载任务在进行中', 'warning');
            return;
        }

        try {
            isDownloading = true;
            downloadBtn.disabled = true;
            progressContainer.classList.remove('hidden');
            showStatus('正在准备下载...', 'info');

            const tab = await getActiveTab();
            const videoName = await getDefaultVideoName(tab);

            const res = await chrome.runtime.sendMessage({
                action: 'downloadM3U8',
                m3u8Url: currentVideoUrl,
                videoName,
                tabId: tab.id
            });

            if (!res?.success) {
                throw new Error(res?.error || '下载启动失败');
            }
            showStatus('下载已开始', 'success');
        } catch (e) {
            showStatus('启动下载失败: ' + e.message, 'error');
            downloadBtn.disabled = false;
            isDownloading = false;
            progressContainer.classList.add('hidden');
        }
    }

    async function getDefaultVideoName(tab) {
        const title = (tab.title || '').trim();
        if (title) return sanitizeFileName(title);

        try {
            const [{ result }] = await chrome.scripting.executeScript({
                target: { tabId: tab.id },
                func: () => {
                    const by = (attr, val) => document.querySelector(`meta[${attr}="${val}"]`);
                    const get = (el) => el?.getAttribute('content')?.trim() || '';
                    const candidates = [
                        document.title?.trim(),
                        get(by('property', 'og:title')),
                        get(by('name', 'twitter:title')),
                        get(by('name', 'title'))
                    ];
                    return candidates.find(Boolean) || '';
                }
            });
            if (result) return sanitizeFileName(result);
        } catch {}

        return `video_${Date.now()}`;
    }
});

function truncateUrl(url, max) {
    return url.length <= max ? url : url.substring(0, max - 3) + '...';
}

function sanitizeFileName(name) {
    return name.replace(/[\\:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
}

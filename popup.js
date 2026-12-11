// popup.js
const DEBUG = false;
const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

const URL_STORAGE_KEY = 'detectedUrls';

document.addEventListener('DOMContentLoaded', async () => {
    const statusDiv = document.getElementById('status');
    const videoInfoDiv = document.getElementById('videoInfo');
    const videoListDiv = document.getElementById('videoList');
    const progressContainer = document.getElementById('progressContainer');
    const progressFill = document.getElementById('progressFill');
    const progressText = document.getElementById('progressText');

    let progressPort = null;
    let allItems = []; // { url, duration, isMaster, tabId, pageUrl, status, percentage, dom }

    connectProgressPort();
    await detectVideo();

    document.getElementById('refreshLink').addEventListener('click', (e) => {
        e.preventDefault();
        detectVideo();
    });

    // ========== Progress Port ==========
    function connectProgressPort() {
        try {
            progressPort = chrome.runtime.connect({ name: 'downloadProgress' });
            progressPort.onMessage.addListener(handleProgressMessage);
            progressPort.onDisconnect.addListener(() => {
                progressPort = null;
                setTimeout(() => { if (!progressPort) connectProgressPort(); }, 1000);
            });
        } catch (e) {
            warn('Progress port connect failed:', e);
        }

        chrome.runtime.sendMessage({ action: 'checkDownloadStatus' }, (res) => {
            if (res?.isDownloading && res.queue) {
                applyQueueState(res.queue);
            }
        });
    }

    function handleProgressMessage(msg) {
        if (msg.type === 'queueUpdate' && msg.queue) {
            applyQueueState(msg.queue);
            updateGlobalProgress(msg.queue);
        } else if (msg.type === 'progress') {
            const item = allItems.find(i => i.url === msg.url);
            if (item) {
                item.percentage = msg.percentage || 0;
                if (msg.percentage >= 100) item.status = 'completed';
                else if (item.status !== 'active') item.status = 'active';
                refreshItemDom(item);
            }
            updateGlobalBar(msg.percentage, msg.message);
        } else if (msg.type === 'error') {
            showStatus('下载失败: ' + msg.error, 'error');
            if (msg.url) updateItemProgress(msg.url, 0, '', 'error');
        }
    }

    function applyQueueState(queue) {
        // taskId 现在是「url#序号」的唯一值，UI 侧仍按 url 归并
        const map = {};
        queue.forEach(t => { map[t.url] = t; });

        // 记录此次更新前处于活跃/排队状态的项
        const prevInQueue = new Set(
            allItems
                .filter(i => i.status === 'active' || i.status === 'queued' || i.status === 'cancelling')
                .map(i => i.url)
        );

        allItems.forEach(item => {
            const q = map[item.url];
            if (q) {
                // 仍在队列中：同步状态
                item.taskId = q.taskId;
                item.status = q.status;
                item.percentage = q.percentage || 0;
            } else if (prevInQueue.has(item.url)) {
                // 从队列中消失 → 完成（进度到100）或取消/出错
                item.status = item.percentage >= 100 ? 'completed' : 'idle';
                if (item.status === 'idle') item.percentage = 0;
            }
            refreshItemDom(item);
        });
    }

    function updateItemProgress(taskId, pct, msg, statusOverride) {
        const item = allItems.find(i => i.url === taskId);
        if (!item) return;
        if (statusOverride) item.status = statusOverride;
        item.percentage = pct || 0;
        refreshItemDom(item);
    }

    function updateGlobalProgress(queue) {
        const active = queue.find(t => t.status === 'active');
        if (active) {
            updateGlobalBar(active.percentage || 0);
        } else {
            progressContainer.classList.add('hidden');
        }
    }

    function updateGlobalBar(pct, msg) {
        if (pct > 0) {
            progressContainer.classList.remove('hidden');
            progressFill.style.width = `${pct}%`;
            progressText.textContent = msg || `下载中... ${Math.round(pct)}%`;
            document.getElementById('progressPercentage').textContent = `${Math.round(pct)}%`;
            if (pct >= 100) {
                setTimeout(() => progressContainer.classList.add('hidden'), 3000);
            }
        }
    }

    // ========== Video Detection ==========
    async function detectVideo() {
        showStatus('正在检测页面中的视频...', 'info');
        allItems = [];
        try {
            const res = await chrome.runtime.sendMessage({ action: 'getAllDetectedUrls' });
            if (!res?.success || !res.tabs?.length) {
                showStatus('未检测到视频链接', 'error');
                return;
            }

            // 收集所有 tab 的 URL 并验证
            const flat = [];
            for (const tab of res.tabs) {
                for (const url of tab.urls) {
                    flat.push({ url, tabId: tab.tabId, pageUrl: tab.pageUrl });
                }
            }

            const validated = await validateUrls(flat.map(f => f.url));
            // 映射回 tab 信息
            const result = [];
            for (const v of validated) {
                const src = flat.find(f => f.url === v.url);
                result.push({
                    ...v,
                    tabId: src?.tabId || 0,
                    pageUrl: src?.pageUrl || '',
                    status: 'idle',
                    percentage: 0
                });
            }

            if (result.length === 0) {
                const lastError = await takeLastError();
                showStatus(lastError
                    ? `未检测到可用链接，上次下载失败：${lastError.error}`
                    : '未检测到有效的视频链接', 'error');
                return;
            }

            allItems = result;
            showAllVideos(result);

            const lastError = await takeLastError();
            if (lastError) {
                showStatus(`上次下载失败：${lastError.error}`, 'error');
            } else {
                showStatus(`找到 ${result.length} 条视频链接`, 'success');
            }
        } catch (e) {
            showStatus('检测视频失败: ' + e.message, 'error');
        }
    }

    // 后台下载失败时写入的最近一次错误（popup 关着也能看到）
    async function takeLastError() {
        try {
            const { lastError } = await chrome.storage.session.get('lastError');
            if (!lastError) return null;
            await chrome.storage.session.remove('lastError');
            const fresh = Date.now() - (lastError.at || 0) < 10 * 60 * 1000;
            return fresh ? lastError : null;
        } catch {
            return null;
        }
    }

    // ========== URL Validation ==========
    async function validateUrls(urls) {
        const unique = [...new Set(urls)];
        const results = [];
        for (const url of unique) {
            const info = await validateM3u8(url);
            // 能读到内容但不是 HLS → 明确排除；读不到（CORS/403/超时）→ 保留并标记受限，
            // 交给后台的直连/代理回退链判断，不在这里替它做决定
            if (info.definitive) continue;
            results.push({
                url,
                duration: info.duration || (info.isMaster ? '主播放列表' : '未知'),
                isMaster: !!info.isMaster,
                variantNames: info.variantNames || [],
                needsProxy: !!info.needsProxy
            });
        }

        // 合并主播放列表与其子流
        const masters = results.filter(r => r.isMaster);
        const streams = results.filter(r => !r.isMaster);
        for (const master of masters) {
            const matched = streams.some(s => {
                const base = s.url.split('/').pop();
                return master.variantNames.includes(base);
            });
            if (matched) {
                const idx = results.indexOf(master);
                if (idx >= 0) results.splice(idx, 1);
            }
        }

        return results;
    }

    async function validateM3u8(url) {
        let response;
        try {
            response = await fetch(url, {
                method: 'GET',
                credentials: 'include',
                redirect: 'follow',
                signal: AbortSignal.timeout(10000)
            });
        } catch (e) {
            return { valid: false, needsProxy: true, reason: e.message };
        }

        if (!response.ok) {
            return { valid: false, needsProxy: true, reason: `HTTP ${response.status}` };
        }

        let text;
        try {
            text = await response.text();
        } catch (e) {
            return { valid: false, needsProxy: true, reason: e.message };
        }

        if (!text.includes('#EXTM3U')) return { valid: false, definitive: true };

        // 按内容判断，不看文件后缀：分片可能是 .ts / .m4s / .mp4 / .aac，也可能没有后缀
        const lines = text.split('\n').map(l => l.trim());
        const hasVariants = lines.some(l => l.startsWith('#EXT-X-STREAM-INF:'));
        const hasSegments = lines.some(l => l.startsWith('#EXTINF:'));
        if (!hasVariants && !hasSegments) return { valid: false, definitive: true };

        const isMaster = hasVariants && !hasSegments;
        const variantNames = isMaster
            ? lines.filter(l => !l.startsWith('#') && l.includes('.m3u8')).map(l => l.split('/').pop())
            : [];

        return { valid: true, duration: parseDuration(lines), isMaster, variantNames };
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
        if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        return `${m}:${s.toString().padStart(2, '0')}`;
    }

    // ========== UI Rendering ==========
    function showAllVideos(items) {
        videoListDiv.innerHTML = '';
        document.getElementById('videoCountText').textContent = `共 ${items.length} 条`;

        // 按来源分组
        const groups = {};
        items.forEach(item => {
            const key = item.pageUrl || `tab:${item.tabId}`;
            if (!groups[key]) groups[key] = { pageUrl: item.pageUrl || key, items: [] };
            groups[key].items.push(item);
        });

        let globalIndex = 0;
        for (const [key, group] of Object.entries(groups)) {
            // 来源标签
            const sourceLabel = document.createElement('div');
            sourceLabel.className = 'source-label';
            sourceLabel.title = group.pageUrl;
            const domain = extractDomain(group.pageUrl);
            sourceLabel.innerHTML = `<span class="source-icon">📄</span> ${domain}`;
            videoListDiv.appendChild(sourceLabel);

            // 创建列表
            const list = document.createElement('div');
            list.className = 'url-list';

            group.items.forEach(item => {
                globalIndex++;
                const el = createItemDom(item, globalIndex);
                item.dom = el;
                list.appendChild(el);
            });

            videoListDiv.appendChild(list);
        }

        videoInfoDiv.classList.remove('hidden');
    }

    function createItemDom(item, index) {
        const el = document.createElement('div');
        el.className = 'url-item';
        el.dataset.url = item.url;
        el.dataset.tabId = item.tabId;

        el.innerHTML = `
            <div class="item-top">
                <span class="url-number">${index}.</span>
                <div class="url-text-container">
                    <div class="url-text">${truncateUrl(item.url, 50)}</div>
                    <div class="item-meta">
                        ${item.duration !== '未知' ? `<span class="video-duration">时长: ${item.duration}</span>` : ''}
                        <span class="item-status ${item.status}"></span>
                        ${item.needsProxy ? '<span class="proxy-tag" title="扩展直连被拒，下载时会改走页面上下文">受限</span>' : ''}
                    </div>
                </div>
                <div class="item-actions">
                    <button class="btn-item btn-dl" title="下载">⬇</button>
                    <button class="btn-item btn-del" title="删除">✕</button>
                </div>
            </div>
        `;

        // 事件绑定
        el.querySelector('.btn-dl').addEventListener('click', (e) => {
            e.stopPropagation();
            startDownload(item);
        });
        el.querySelector('.btn-del').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteUrl(item);
        });

        return el;
    }

    function refreshItemDom(item) {
        const el = item.dom;
        if (!el) return;

        // 状态文本
        const statusEl = el.querySelector('.item-status');
        if (statusEl) {
            statusEl.className = 'item-status ' + item.status;
            statusEl.textContent = statusLabel(item);
        }

        // 按钮状态（活跃/排队中 → ⏹取消，其他 → ⬇下载）
        const dlBtn = el.querySelector('.btn-dl');
        if (dlBtn) {
            if (item.status === 'active' || item.status === 'queued' || item.status === 'cancelling') {
                dlBtn.textContent = '⏹';
                dlBtn.title = '取消';
            } else {
                dlBtn.textContent = '⬇';
                dlBtn.title = '下载';
            }
        }
    }

    function statusLabel(item) {
        switch (item.status) {
            case 'active': return `下载中 ${item.percentage}%`;
            case 'queued': {
                const pos = allItems.filter(i => i.status === 'queued' && i.url !== item.url).length + 1;
                return `排队中 #${pos}`;
            }
            case 'cancelling': return '取消中…';
            case 'completed': return '已完成 ✓';
            case 'error': return '下载失败';
            default: return '';
        }
    }

    // ========== Actions ==========
    async function startDownload(item) {
        // 取消正在下载、排队或取消中的任务
        if (item.status === 'active' || item.status === 'queued' || item.status === 'cancelling') {
            try {
                await chrome.runtime.sendMessage({ action: 'cancelDownload', taskId: item.taskId || item.url });
                showStatus('已取消下载', 'info');
                // 状态由 queueUpdate 自动复位，不做手动修改避免竞态
            } catch {}
            return;
        }

        try {
            const tabId = item.tabId || (await getActiveTab()).id;
            const videoName = await getDefaultVideoName(item);

            const res = await chrome.runtime.sendMessage({
                action: 'downloadM3U8',
                m3u8Url: item.url,
                videoName,
                tabId
            });

            if (!res?.success) {
                item.status = 'error';
                refreshItemDom(item);
                showStatus('下载失败: ' + (res?.error || '未知错误'), 'error');
            } else {
                showStatus('下载已加入队列', 'success');
                // 状态由 background 的 queueUpdate 确认后设置
            }
        } catch (e) {
            item.status = 'error';
            refreshItemDom(item);
            showStatus('启动下载失败: ' + e.message, 'error');
        }
    }

    async function deleteUrl(item) {
        try {
            await chrome.runtime.sendMessage({
                action: 'deleteDetectedUrl',
                targetTabId: item.tabId,
                targetUrl: item.url
            });
            // 从列表中移除
            allItems = allItems.filter(i => i.url !== item.url);
            if (item.dom) item.dom.remove();
            document.getElementById('videoCountText').textContent = `共 ${allItems.length} 条`;
            if (allItems.length === 0) {
                showStatus('已清空所有视频链接', 'info');
            }
        } catch {}
    }

    async function getActiveTab() {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tabs[0]?.id) throw new Error('未找到活动标签页');
        return tabs[0];
    }

    async function getDefaultVideoName(item) {
        // 先尝试用条目自己的标签页标题（多标签页下载时不会串名）
        try {
            const tab = await chrome.tabs.get(item.tabId);
            const title = tab?.title?.trim();
            if (title) {
                const name = sanitizeFileName(title);
                if (name) return name;
            }
        } catch {}

        // 拿不到标题（没有 tabs 权限 / 标签页已关）时，用来源域名兜底
        if (item.pageUrl) {
            try {
                const host = new URL(item.pageUrl).hostname;
                const name = sanitizeFileName(host);
                if (name) return name;
            } catch {}
        }

        try {
            const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
            const title = tabs[0]?.title?.trim();
            if (title) {
                const name = sanitizeFileName(title);
                if (name) return name;
            }
        } catch {}

        return `video_${Date.now()}`;
    }

    // ========== Helpers ==========
    function showStatus(msg, type) {
        statusDiv.textContent = msg;
        statusDiv.className = `status ${type}`;
        statusDiv.classList.remove('hidden');
    }

    function extractDomain(url) {
        try { return new URL(url).hostname; } catch { return url; }
    }
});

function truncateUrl(url, max) {
    return url.length <= max ? url : url.substring(0, max - 3) + '...';
}

function sanitizeFileName(name) {
    return (name || '')
        // 控制字符与 Windows/Chrome 非法字符（含路径分隔符，否则会被当成子目录）
        .replace(/[\u0000-\u001f\\/:*?"<>|]+/g, '_')
        .replace(/\s+/g, ' ')
        .replace(/^[.\s]+/, '')
        .replace(/[.\s]+$/, '')
        .slice(0, 120)
        .trim();
}

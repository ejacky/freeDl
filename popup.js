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
    let currentVideoUrl = null;   // 「正在看的」那个视频
    let showAllMode = false;      // 默认只看当前视频
    let queueList = [];           // 最近一次队列快照
    let queueByKey = new Map();   // mediaKey → 队列任务
    let history = {};             // downloadHistory 缓存

    connectProgressPort();
    await detectVideo();

    document.getElementById('refreshLink').addEventListener('click', (e) => {
        e.preventDefault();
        detectVideo();
    });

    document.getElementById('toggleAllLink').addEventListener('click', (e) => {
        e.preventDefault();
        showAllMode = !showAllMode;
        renderVideoList();
    });

    document.getElementById('clearHistoryLink').addEventListener('click', async (e) => {
        e.preventDefault();
        const count = Object.keys(history).length;
        try {
            await chrome.storage.local.remove('downloadHistory');
        } catch {}
        history = {};
        applyHistoryToItems();
        updateHistoryLink();
        showStatus(count ? `已清除 ${count} 条下载记录` : '没有下载记录', 'info');
    });

    // 另一个窗口下完的文件，这里同步过来
    if (chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local' || !changes.downloadHistory) return;
            history = changes.downloadHistory.newValue || {};
            applyHistoryToItems();
            updateHistoryLink();
        });
    }

    // 每个标签页只取一次标题（多标签页时避免重复查询）
    async function loadTabTitles(tabIds) {
        const map = new Map();
        await Promise.all(tabIds.map(async (tabId) => {
            try {
                const tab = await chrome.tabs.get(tabId);
                const name = sanitizeFileName(tab?.title || '');
                if (name) map.set(tabId, name);
            } catch {
                /* 没有 tabs 权限或标签页已关闭 */
            }
        }));
        return map;
    }

    function hostFallbackName(pageUrl) {
        if (!pageUrl) return '';
        try {
            return sanitizeFileName(new URL(pageUrl).hostname);
        } catch {
            return '';
        }
    }

    async function loadHistoryCache() {
        try {
            const data = await chrome.storage.local.get('downloadHistory');
            return data.downloadHistory || {};
        } catch {
            return {};
        }
    }

    // 把历史合并进每一行；队列中的行由 resolveStatus 保持为进行态
    function applyHistoryToItems() {
        for (const item of allItems) {
            const key = historyKeyFor(item.url);
            item.historyKey = key;
            const entry = key ? history[key] : null;
            item.baseStatus = baseStatusFromHistory(entry);
            item.live = !!(entry && entry.live);
            item.errorMessage = entry && entry.ok === false ? (entry.error || '') : '';
            item.status = resolveStatus(item, queueByKey);
            refreshItemDom(item);
        }
    }

    function updateHistoryLink() {
        const link = document.getElementById('clearHistoryLink');
        if (!link) return;
        link.classList.toggle('hidden', Object.keys(history).length === 0);
    }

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
            // 只更新百分比，状态一律由 resolveStatus 决定
            const item = findItemByKey(msg.mediaKey);
            if (item) {
                item.percentage = msg.percentage || 0;
                refreshItemDom(item);
            }
            updateGlobalBar(msg.percentage, msg.message);
        } else if (msg.type === 'taskFinished') {
            applyTaskOutcome(msg);
        } else if (msg.type === 'error') {
            // 兜底：没有走到 taskFinished 的异常（例如 offscreen 未捕获错误）
            showStatus('下载失败: ' + msg.error, 'error');
        }
    }

    function findItemByKey(mediaKey) {
        if (!mediaKey) return null;
        return allItems.find(i => i.mediaKey === mediaKey) || null;
    }

    // 后台发来的显式终态，不再靠百分比猜
    function applyTaskOutcome(msg) {
        const item = findItemByKey(msg.mediaKey);
        if (!item) return;

        const next = nextBaseStatus(item.baseStatus, msg.outcome, msg.error);
        item.baseStatus = next.baseStatus;
        item.errorMessage = next.errorMessage;

        if (msg.live) item.live = true;
        if (msg.filename) item.filename = msg.filename;
        item.status = resolveStatus(item, queueByKey);
        refreshItemDom(item);

        // 失败/中断时把全局进度条收起来，别停在 90%
        if (msg.outcome === 'failed' || msg.outcome === 'interrupted') {
            progressContainer.classList.add('hidden');
        }
    }

    function applyQueueState(queue) {
        queueList = Array.isArray(queue) ? queue : [];
        queueByKey = new Map();
        for (const t of queueList) {
            if (t.mediaKey) queueByKey.set(t.mediaKey, t);
        }

        // 页面已经切走、但任务还在跑：合成一行，保证还能看到并取消
        if (ensureQueueRows(queueList)) renderVideoList();

        for (const item of allItems) {
            const q = queueByKey.get(item.mediaKey);
            if (q) {
                item.taskId = q.taskId;
                item.percentage = q.percentage || 0;
            } else {
                item.percentage = item.baseStatus === 'downloaded' ? 100 : 0;
            }
            item.status = resolveStatus(item, queueByKey);
            refreshItemDom(item);
        }
    }

    // 返回是否新增了行
    function ensureQueueRows(queue) {
        let added = false;
        for (const task of queue) {
            if (!task.mediaKey) continue;
            if (allItems.some(i => i.mediaKey === task.mediaKey)) continue;

            allItems.unshift({
                url: task.url,
                mediaKey: task.mediaKey,
                tabId: task.tabId || 0,
                pageUrl: '',
                order: Number.MAX_SAFE_INTEGER,
                duration: '未知',
                isMaster: false,
                needsProxy: false,
                variantUrls: [],
                audioUrls: [],
                audioOnly: false,
                baseStatus: 'available',
                status: task.status || 'active',
                percentage: task.percentage || 0,
                errorMessage: '',
                lastActivity: 0,
                baseName: task.videoName || '',
                displayName: task.videoName || '下载中的视频',
                synthetic: true
            });
            added = true;
        }
        return added;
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

            // 收集所有 tab 的 URL；order 保留检测顺序（越晚检测到越靠后）
            const activityByTab = new Map();
            const flat = [];
            let order = 0;
            for (const tab of res.tabs) {
                activityByTab.set(tab.tabId, tab.activity || {});
                for (const url of tab.urls) {
                    flat.push({ url, tabId: tab.tabId, pageUrl: tab.pageUrl, order: order++ });
                }
            }

            // 同一个视频的多码率清单 / 独立音轨在这里合并成一条
            const videos = await collectVideos(flat);
            const result = videos.map(v => ({
                ...v,
                mediaKey: mediaKeyFor(v.url),
                baseStatus: 'available',
                status: 'available',
                errorMessage: '',
                percentage: 0,
                // 分片还在被请求的时间：判断「哪个视频正在看」
                lastActivity: (activityByTab.get(v.tabId) || {})[idToken(v.url)] || 0
            }));

            if (result.length === 0) {
                const lastError = await takeLastError();
                showStatus(lastError
                    ? `未检测到可用链接，上次下载失败：${lastError.error}`
                    : '未检测到有效的视频链接', 'error');
                return;
            }

            // 视频名称：同一个标签页只查一次标题，拿不到就用域名兜底
            const titleByTab = await loadTabTitles([...new Set(result.map(i => i.tabId))]);
            for (const item of result) {
                item.baseName = titleByTab.get(item.tabId) || hostFallbackName(item.pageUrl);
            }
            composeDisplayNames(result);

            allItems = result;
            history = await loadHistoryCache();
            applyHistoryToItems();
            updateHistoryLink();
            currentVideoUrl = pickCurrentVideoUrl(result);
            showAllMode = false;
            renderVideoList();

            const lastError = await takeLastError();
            if (lastError) {
                showStatus(`上次下载失败：${lastError.error}`, 'error');
            } else {
                showStatus(`找到 ${result.length} 个视频`, 'success');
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

    // 校验、分组与合并逻辑在文件底部（顶层函数，便于单元测试）

    // ========== UI Rendering ==========
    // 默认只显示「正在看的」那个视频，其余收在「显示全部」后面
    function renderVideoList() {
        // 「只看当前」时仍要显示：正在下载/排队的（含页面已切走的合成行）
        const visible = (!showAllMode && currentVideoUrl)
            ? allItems.filter(i => i.url === currentVideoUrl
                || i.synthetic
                || i.status === 'active'
                || i.status === 'queued'
                || i.status === 'cancelling'
                || i.status === 'saving')
            : allItems;

        showAllVideos(visible);

        const countEl = document.getElementById('videoCountText');
        countEl.textContent = visible.length === allItems.length
            ? `共 ${allItems.length} 条`
            : `当前 ${visible.length} / 共 ${allItems.length} 条`;

        const toggle = document.getElementById('toggleAllLink');
        if (allItems.length <= 1) {
            toggle.classList.add('hidden');
        } else {
            toggle.classList.remove('hidden');
            toggle.textContent = showAllMode ? '只看当前视频' : `显示全部 ${allItems.length} 个`;
        }
    }

    function showAllVideos(items) {
        videoListDiv.innerHTML = '';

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
            const domain = String(group.pageUrl).startsWith('tab:')
                ? '下载任务（页面已切走）'
                : extractDomain(group.pageUrl);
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
                    <div class="item-title" title="${escapeHtml(item.url)}">${escapeHtml(item.displayName || item.url)}</div>
                    <div class="item-meta">
                        ${item.duration !== '未知' ? `<span class="video-duration">时长: ${item.duration}</span>` : ''}
                        ${resolutionLabel(item.url) ? `<span class="video-duration">${resolutionLabel(item.url)}</span>` : ''}
                        <span class="item-status ${item.status}">${escapeHtml(statusLabel(item, queueList))}</span>
                        ${item.needsProxy ? '<span class="proxy-tag" title="扩展直连被拒，下载时会改走页面上下文">受限</span>' : ''}
                        ${item.hasSeparateAudio ? '<span class="audio-tag" title="该源把音轨单独提供，下载结果为无声视频">音轨分离</span>' : ''}
                    </div>
                    <div class="item-error hidden"></div>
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

        el.dataset.status = item.status;

        const statusEl = el.querySelector('.item-status');
        if (statusEl) {
            statusEl.className = 'item-status ' + item.status;
            statusEl.textContent = statusLabel(item, queueList);
        }

        // 失败/中断：行内给一行原因，tooltip 里放全文
        const errEl = el.querySelector('.item-error');
        if (errEl) {
            const showError = (item.status === 'failed' || item.status === 'interrupted') && item.errorMessage;
            errEl.textContent = showError ? item.errorMessage : '';
            errEl.title = showError ? item.errorMessage : '';
            errEl.classList.toggle('hidden', !showError);
        }

        // 按钮：在途 → 取消；已下载 → 重新下载；失败 → 重试；暂不支持 → 禁用
        const dlBtn = el.querySelector('.btn-dl');
        if (dlBtn) {
            const inFlight = item.status === 'active' || item.status === 'queued' || item.status === 'cancelling';
            if (inFlight) {
                dlBtn.textContent = '⏹';
                dlBtn.title = '取消';
            } else {
                dlBtn.textContent = '⬇';
                dlBtn.title = item.status === 'downloaded' ? '重新下载'
                    : (item.status === 'failed' || item.status === 'interrupted') ? '重试' : '下载';
            }
            dlBtn.disabled = item.status === 'unsupported' || item.status === 'saving';
        }
    }

    // ========== Actions ==========
    async function startDownload(item) {
        if (item.status === 'unsupported') {
            showStatus('该视频暂不支持下载（加密流或 BYTERANGE 清单）', 'error');
            return;
        }

        // 在途任务 → 取消
        if (item.status === 'active' || item.status === 'queued' || item.status === 'cancelling') {
            const res = await chrome.runtime
                .sendMessage({ action: 'cancelDownload', taskId: item.taskId || item.url })
                .catch(() => null);
            if (res?.success === false) showStatus(res.error || '取消失败', 'error');
            else showStatus('已取消下载', 'info');
            return;
        }

        try {
            const tabId = item.tabId || (await getActiveTab()).id;
            // 显示什么名字就存成什么名字
            const videoName = item.baseName || await getDefaultVideoName(item);

            const res = await chrome.runtime.sendMessage({
                action: 'downloadM3U8',
                m3u8Url: item.url,
                videoName,
                tabId
            });

            if (res?.alreadyQueued) {
                showStatus('该视频已在下载队列中', 'info');
                return;
            }
            if (!res?.success) {
                item.baseStatus = 'failed';
                item.errorMessage = res?.error || '未知错误';
                item.status = resolveStatus(item, queueByKey);
                refreshItemDom(item);
                showStatus('下载失败: ' + item.errorMessage, 'error');
            } else {
                showStatus('下载已加入队列', 'success');
            }
        } catch (e) {
            item.baseStatus = 'failed';
            item.errorMessage = e.message;
            item.status = resolveStatus(item, queueByKey);
            refreshItemDom(item);
            showStatus('启动下载失败: ' + e.message, 'error');
        }
    }

    async function deleteUrl(item) {
        try {
            const inFlight = item.status === 'active' || item.status === 'queued' || item.status === 'cancelling';
            if (inFlight) {
                // 先取消再删行，避免「行没了但还在后台下载」
                await chrome.runtime
                    .sendMessage({ action: 'cancelDownload', taskId: item.taskId || item.url })
                    .catch(() => {});
            }
            await chrome.runtime.sendMessage({
                action: 'deleteDetectedUrl',
                targetTabId: item.tabId,
                targetUrl: item.url
            });
            // 从列表中移除
            allItems = allItems.filter(i => i.url !== item.url);
            if (currentVideoUrl === item.url) {
                currentVideoUrl = pickCurrentVideoUrl(allItems);
            }
            renderVideoList();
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

// 标题来自页面，是不可信文本：拼进 innerHTML 前必须转义
function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
}

// 同一页面的多个视频标题相同，用序号区分（序号只用于显示，不进文件名）
function composeDisplayNames(items) {
    const counts = new Map();
    for (const item of items) {
        const base = (item.baseName || '').trim();
        if (!base) continue;
        counts.set(base, (counts.get(base) || 0) + 1);
    }

    const seen = new Map();
    items.forEach((item, index) => {
        const base = (item.baseName || '').trim();
        if (!base) {
            item.displayName = `视频 ${index + 1}`;
            return;
        }
        if ((counts.get(base) || 0) <= 1) {
            item.displayName = base;
            return;
        }
        const n = (seen.get(base) || 0) + 1;
        seen.set(base, n);
        item.displayName = n === 1 ? base : `${base}（${n}）`;
    });
    return items;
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

// ========== 播放列表校验与视频归并 ==========
// 下面这些函数放在顶层（不在 DOMContentLoaded 回调里），方便用 node --test 直接测。

const RESOLUTION_RE = /(\d{2,4})x(\d{2,4})/;
const AUDIO_SEGMENT_RE = /^(mp4a|audio|aac|opus|mp3|heaac)$/i;

const MAX_VALIDATE_PER_GROUP = 3;
const VALIDATE_CONCURRENCY = 6;

function formatDuration(sec) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    return `${m}:${s.toString().padStart(2, '0')}`;
}

function parseDuration(lines) {
    let total = 0;
    for (const line of lines) {
        if (!line.startsWith('#EXTINF:')) continue;
        const m = line.match(/#EXTINF:([\d.]+)/);
        if (m) total += parseFloat(m[1]) || 0;
    }
    return total > 0 ? formatDuration(total) : null;
}

// 与 SW 共用同一套识别逻辑（media-key.js）
function normalizeVideoUrl(url) {
    return FreeDlMedia.normalizeVideoUrl(url);
}

function resolveAgainst(ref, base) {
    try {
        return new URL(ref, base).href;
    } catch {
        return null;
    }
}

// 路径里带 mp4a / audio / aac 这类目录段 → 音轨清单
function isAudioPath(url) {
    try {
        const segs = new URL(url).pathname.split('/').filter(Boolean);
        return segs.slice(0, -1).some(s => AUDIO_SEGMENT_RE.test(s));
    } catch {
        return false;
    }
}

function resolutionOf(url) {
    try {
        const m = new URL(url).pathname.match(RESOLUTION_RE);
        return m ? Number(m[1]) * Number(m[2]) : 0;
    } catch {
        return 0;
    }
}

function resolutionLabel(url) {
    try {
        const m = new URL(url).pathname.match(RESOLUTION_RE);
        return m ? `${m[1]}×${m[2]}` : '';
    } catch {
        return '';
    }
}

// 与 SW 共用同一套识别逻辑（media-key.js）
function looksLikeIdSegment(seg) {
    return FreeDlMedia.looksLikeIdSegment(seg);
}

function groupKeyFor(url) {
    return FreeDlMedia.mediaKeyFor(url);
}

function mediaKeyFor(url) {
    return FreeDlMedia.mediaKeyFor(url);
}

function idToken(url) {
    return FreeDlMedia.idToken(url);
}

function historyKeyFor(url) {
    return FreeDlMedia.historyKeyFor(url);
}

// 历史记录 → 基础状态（与队列无关的那一层）
function baseStatusFromHistory(entry) {
    if (!entry) return 'available';
    if (entry.outcome === 'interrupted') return 'interrupted';
    return entry.ok ? 'downloaded' : 'failed';
}

// 状态优先级：暂不支持 > 保存中 > 下载中 > 排队中 > 取消中 > 中断 > 失败 > 已下载 > 可下载
function resolveStatus(item, queueByKey) {
    if (item.unsupported) return 'unsupported';
    const q = (queueByKey && item.mediaKey) ? queueByKey.get(item.mediaKey) : null;
    if (q) {
        if (q.status === 'saving') return 'saving';
        if (q.status === 'active') return 'active';
        if (q.status === 'queued') return 'queued';
        if (q.status === 'cancelling') return 'cancelling';
    }
    return item.baseStatus || 'available';
}

function statusLabel(item, queue) {
    switch (item.status) {
        case 'unsupported': return '暂不支持';
        case 'saving': return '正在保存…';
        case 'active': return `下载中 ${item.percentage || 0}%`;
        case 'queued': {
            const queued = (queue || []).filter(t => t.status === 'queued');
            const idx = queued.findIndex(t => t.mediaKey === item.mediaKey);
            return idx >= 0 ? `排队中 #${idx + 1}` : '排队中';
        }
        case 'cancelling': return '取消中…';
        case 'interrupted': return '已中断';
        case 'failed': return '下载失败';
        case 'downloaded': return item.live ? '已下载（直播）' : '已下载';
        default: return '可下载';
    }
}

// 终态 → 新的 baseStatus。取消不改变原有底色
function nextBaseStatus(currentBase, outcome, error) {
    if (outcome === 'downloaded') return { baseStatus: 'downloaded', errorMessage: '' };
    if (outcome === 'failed') return { baseStatus: 'failed', errorMessage: error || '' };
    if (outcome === 'interrupted') return { baseStatus: 'interrupted', errorMessage: error || '' };
    return { baseStatus: currentBase, errorMessage: '' };
}

// 当前正在看的视频：活动时间最新的那个；都没活动时退化为最近检测到的
function pickCurrentVideoUrl(items) {
    let best = null;
    for (const item of items) {
        if (item.synthetic) continue;   // 页面已切走的任务不参与「当前视频」评选
        if (!best) { best = item; continue; }
        const a = item.lastActivity || 0;
        const b = best.lastActivity || 0;
        if (a !== b) {
            if (a > b) best = item;
            continue;
        }
        if ((item.order || 0) > (best.order || 0)) best = item;
    }
    return best ? best.url : null;
}

// 组内优先：视频流优先于音轨，其次分辨率高的优先
function sortCandidates(members) {
    return members.slice().sort((a, b) => {
        const audio = (isAudioPath(a.url) ? 1 : 0) - (isAudioPath(b.url) ? 1 : 0);
        if (audio !== 0) return audio;
        const res = resolutionOf(b.url) - resolutionOf(a.url);
        if (res !== 0) return res;
        return (a.order || 0) - (b.order || 0);
    });
}

function collectVariantUrls(lines, base) {
    const urls = [];
    for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
        for (let j = i + 1; j < lines.length; j++) {
            const line = lines[j];
            if (!line || line.startsWith('#')) continue;
            const abs = resolveAgainst(line, base);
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
        const abs = resolveAgainst(m[1], base);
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

    // 404/410：资源不存在，不可能是被防盗链保护的播放列表
    if (response.status === 404 || response.status === 410) {
        return { valid: false, definitive: true };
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

    // 以重定向后的最终地址为基准解析相对路径
    const base = response.url || url;
    const lines = text.split('\n').map(l => l.trim());
    const hasVariants = lines.some(l => l.startsWith('#EXT-X-STREAM-INF:'));
    const hasSegments = lines.some(l => l.startsWith('#EXTINF:'));
    if (!hasVariants && !hasSegments) return { valid: false, definitive: true };

    const isMaster = hasVariants && !hasSegments;
    return {
        valid: true,
        duration: parseDuration(lines),
        isMaster,
        variantUrls: isMaster ? collectVariantUrls(lines, base) : [],
        audioUrls: isMaster ? collectAudioUrls(lines, base) : [],
        audioOnly: !isMaster && detectAudioOnly(lines, base),
        // 下载器不支持的形态：提前标出来，不要让用户反复下载必然失败
        unsupported: /#EXT-X-KEY:[^\n]*METHOD=(?!NONE)/i.test(text) || /#EXT-X-BYTERANGE:/i.test(text)
    };
}

// master 的子流（变体 / 音轨）不应单独成行
function dropChildrenOfMasters(entries) {
    const childKeys = new Set();
    for (const entry of entries) {
        if (!entry.isMaster) continue;
        for (const child of [...(entry.variantUrls || []), ...(entry.audioUrls || [])]) {
            if (child) childKeys.add(normalizeVideoUrl(child));
        }
    }
    if (childKeys.size === 0) return entries;
    return entries.filter(entry => !childKeys.has(normalizeVideoUrl(entry.url)));
}

function entryWeight(entry) {
    return (entry.needsProxy ? 0 : 4) + (entry.isMaster ? 2 : 0) + (resolutionOf(entry.url) > 0 ? 1 : 0);
}

// 同一路径不同 ?token= 只留一条
function dedupeByNormalizedUrl(entries) {
    const byKey = new Map();
    for (const entry of entries) {
        const key = normalizeVideoUrl(entry.url);
        const prev = byKey.get(key);
        if (!prev || entryWeight(entry) > entryWeight(prev)) byKey.set(key, entry);
    }
    return [...byKey.values()];
}

async function mapLimit(items, limit, worker) {
    const queue = items.slice();
    const runners = [];
    const count = Math.min(limit, queue.length);
    for (let i = 0; i < count; i++) {
        runners.push((async () => {
            while (queue.length) {
                const item = queue.shift();
                await worker(item);
            }
        })());
    }
    await Promise.all(runners);
}

// 入口：一组 URL → 一行一个视频
async function collectVideos(flat) {
    const groups = new Map();
    for (const entry of flat) {
        const key = groupKeyFor(entry.url);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(entry);
    }

    const picked = [];

    await mapLimit([...groups.values()], VALIDATE_CONCURRENCY, async (members) => {
        const candidates = sortCandidates(members);
        let chosen = null;

        // 每组只验证前几个候选，避免几十条链接各发一次请求
        for (const cand of candidates.slice(0, MAX_VALIDATE_PER_GROUP)) {
            const info = await validateM3u8(cand.url);
            if (info.definitive) continue;
            chosen = {
                url: cand.url,
                tabId: cand.tabId || 0,
                pageUrl: cand.pageUrl || '',
                order: cand.order || 0,
                duration: info.duration || (info.isMaster ? '主播放列表' : '未知'),
                isMaster: !!info.isMaster,
                needsProxy: !!info.needsProxy,
                variantUrls: info.variantUrls || [],
                audioUrls: info.audioUrls || [],
                audioOnly: !!info.audioOnly || isAudioPath(cand.url),
                unsupported: !!info.unsupported
            };
            break;
        }

        if (!chosen) return;

        // 音轨被合并掉了：下载出来会是无声视频，UI 需要提示
        chosen.hasSeparateAudio = !chosen.audioOnly && (
            (chosen.audioUrls || []).length > 0 ||
            members.some(m => m.url !== chosen.url && isAudioPath(m.url))
        );

        picked.push(chosen);
    });

    const merged = dedupeByNormalizedUrl(dropChildrenOfMasters(picked));
    // 最近检测到的视频排在最前
    merged.sort((a, b) => (b.order || 0) - (a.order || 0));
    return merged;
}

// popup.js - popup realm 里唯一的 classic script（scripts 见 popup.html 的加载顺序）
const DEBUG = false;
const log = DEBUG ? console.log.bind(console, '[FreeDl]') : () => {};
const warn = DEBUG ? console.warn.bind(console, '[FreeDl]') : () => {};

const MSG = FreeDlMsg;
const KEYS = FreeDlKeys;
const { resolutionOf, resolutionLabel, RESOLUTION_RE, resolveUrl } = FreeDlUrl;
const { formatDuration, parseDurationSeconds, collectVariantUrls, collectAudioUrls, detectAudioOnly } = FreeDlM3u8;
const { mediaKeyFor, idToken, historyKeyFor, normalizeVideoUrl } = FreeDlMedia;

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
    let expandOthers = false;     // 其它来源默认折叠
    let drillKey = null;          // 下钻中的来源组（点「12 个视频」进入）
    let onlyCurrentVideo = true;  // 当前来源内默认只显示正在播放的那条
    let activeTabIdCache = 0;
    let sourceGroups = [];
    let tabInfoCache = new Map();
    let queueList = [];           // 最近一次队列快照
    let queueByKey = new Map();   // mediaKey → 队列任务
    let history = {};             // downloadHistory 缓存
    const thumbAttempted = new Set();  // 只尝试抓一次，失败不重试

    // 缩略图缓存：看过的视频下次打开也有图（storage.session，随浏览器退出清空）
    const THUMB_CACHE_KEY = KEYS.THUMBS;
    const THUMB_CACHE_MAX = 30;
    let thumbCache = {};
    let thumbCacheChain = Promise.resolve();

    connectProgressPort();
    await detectVideo();

    document.getElementById('refreshLink').addEventListener('click', (e) => {
        e.preventDefault();
        detectVideo();
    });

    document.getElementById('toggleAllLink').addEventListener('click', (e) => {
        e.preventDefault();
        expandOthers = !expandOthers;
        drillKey = null;
        renderVideoList();
    });

    document.getElementById('toggleCurrentLink').addEventListener('click', (e) => {
        e.preventDefault();
        onlyCurrentVideo = !onlyCurrentVideo;
        drillKey = null;
        renderVideoList();
    });

    document.getElementById('clearHistoryLink').addEventListener('click', async (e) => {
        e.preventDefault();
        const count = Object.keys(history).length;
        try {
            // 交给 SW 清：它持有 historyCache，直接删 storage 会在下次下载时被写回来
            await chrome.runtime.sendMessage({ action: MSG.clearHistory });
        } catch {}
        history = {};
        applyHistoryToItems();
        updateHistoryLink();
        showStatus(count ? `已清除 ${count} 条下载记录` : '没有下载记录', 'info');
    });

    // 另一个窗口下完的文件，这里同步过来
    if (chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local' || !changes[KEYS.HISTORY]) return;
            history = changes[KEYS.HISTORY].newValue || {};
            applyHistoryToItems();
            updateHistoryLink();
        });
    }

    // 每个标签页只取一次 { url, title }：跨站后要靠 url 判断还能不能做代理
    async function loadTabInfo(tabIds) {
        const map = new Map();
        await Promise.all(tabIds.map(async (tabId) => {
            try {
                const tab = await chrome.tabs.get(tabId);
                map.set(tabId, {
                    url: tab?.url || '',
                    title: String(tab?.title || '').trim()
                });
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
            const data = await chrome.storage.local.get(KEYS.HISTORY);
            return data[KEYS.HISTORY] || {};
        } catch {
            return {};
        }
    }

    // ========== 缩略图缓存 ==========
    async function loadThumbCache() {
        try {
            const data = await chrome.storage.session.get(THUMB_CACHE_KEY);
            thumbCache = data[THUMB_CACHE_KEY] || {};
        } catch {
            thumbCache = {};
        }
    }

    function applyThumbCache(items) {
        for (const item of items) {
            if (item.thumb || !item.mediaKey) continue;
            const entry = thumbCache[item.mediaKey];
            if (!entry || !entry.src) continue;
            item.thumb = { src: entry.src, kind: entry.kind || 'frame' };
        }
    }

    function persistThumbs(entries) {
        if (!entries.length) return;

        thumbCacheChain = thumbCacheChain.then(async () => {
            const now = Date.now();
            for (const entry of entries) {
                if (!entry.mediaKey || !entry.thumb || !entry.thumb.src) continue;
                thumbCache[entry.mediaKey] = {
                    src: entry.thumb.src,
                    kind: entry.thumb.kind || 'frame',
                    at: now
                };
            }
            thumbCache = pruneThumbCache(thumbCache, THUMB_CACHE_MAX);
            await chrome.storage.session.set({ [THUMB_CACHE_KEY]: thumbCache });
        }).catch(() => {});
    }

    // 把历史合并进每一行；队列中的行由 resolveStatus 保持为进行态
    function applyHistoryToItems() {
        for (const item of allItems) {
            const key = historyKeyFor(item.url);
            item.historyKey = key;
            const entry = key ? history[key] : null;
            item.baseStatus = baseStatusFromHistory(entry);
            item.historyAt = entry && entry.ok === false ? (entry.at || 0) : 0;
            item.sessionFailed = false;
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
    // 队列状态以 SW 为准：包括「空队列」——SW 被回收后必须把幽灵 paused/active 清掉
    async function refreshQueueState() {
        let res = null;
        try {
            res = await chrome.runtime.sendMessage({ action: MSG.checkDownloadStatus });
        } catch {}

        applyQueueState(Array.isArray(res?.queue) ? res.queue : []);
        updateGlobalProgress(queueList);

        try {
            history = await loadHistoryCache();
        } catch {}
        applyHistoryToItems();
        updateHistoryLink();
    }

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

        // 空队列也要应用：否则 SW 回收后行会一直停在 paused
        refreshQueueState().catch(() => {});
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

        if (msg.outcome === 'cancelled') {
            // 取消不写历史；给本会话一个明确的「已取消」，并保留重新下载入口
            item.baseStatus = 'available';
            item.errorMessage = '';
            item.sessionCancelled = true;
            item.sessionFailed = false;
            item.historyAt = 0;
            item.status = resolveStatus(item, queueByKey);
            refreshItemDom(item);
            progressContainer.classList.add('hidden');
            return;
        }

        const next = nextBaseStatus(item.baseStatus, msg.outcome, msg.error);
        item.baseStatus = next.baseStatus;
        item.errorMessage = next.errorMessage;
        // 本会话的终态覆盖历史：失败显示「下载失败」，其它情况不再提「上次失败」
        item.sessionFailed = msg.outcome === 'failed';
        item.historyAt = msg.outcome === 'failed' ? Date.now() : 0;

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
                item.phase = q.phase || '';
                item.percentage = q.percentage || 0;
            } else {
                item.phase = '';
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
        const task = queue.find(t => t.status === 'active' || t.status === 'paused');
        if (!task) {
            progressContainer.classList.add('hidden');
            return;
        }
        const pct = task.percentage || 0;
        if (task.status === 'paused') {
            updateGlobalBar(pct, `已暂停 · ${Math.round(pct)}%`, true);
        } else {
            updateGlobalBar(pct);
        }
    }

    function updateGlobalBar(pct, msg, forceVisible = false) {
        if (pct > 0 || forceVisible) {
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
        thumbAttempted.clear();
        clearListDom();
        try {
            const res = await chrome.runtime.sendMessage({ action: MSG.getAllDetectedUrls });

            if (!res || res.success === false) {
                showStatus(`检测失败：${(res && res.error) || '后台无响应'}`, 'error');
                return;
            }
            if (!res.tabs || res.tabs.length === 0) {
                const orphans = [...new Set((res.orphans || []).map(d => d.url))];
                if (orphans.length > 0) {
                    const first = orphans[0].length > 70 ? orphans[0].slice(0, 70) + '…' : orphans[0];
                    showStatus(`未识别到播放列表 · 最近 ${orphans.length} 个媒体请求（未关联到标签页），例如 ${first}`, 'error');
                    statusDiv.title = orphans.slice(0, 6).join('\n');
                } else {
                    showStatus('未检测到视频链接 · 打开视频并播放后重试', 'error');
                }
                return;
            }

            const activityByTab = new Map();
            const flat = [];
            const debugRecent = [];
            let order = 0;
            for (const tab of res.tabs) {
                activityByTab.set(tab.tabId, tab.activity || {});
                for (const item of (tab.debug || [])) debugRecent.push(item);
                for (const entry of (tab.entries || [])) {
                    flat.push({
                        url: entry.url,
                        tabId: tab.tabId,
                        pageUrl: entry.origin || '',
                        origin: entry.origin || '',
                        title: entry.title || '',
                        closed: !!tab.closed,
                        lastSeen: entry.lastSeen || 0,
                        order: order++
                    });
                }
            }

            // 一条都没捕获到：把「看到过哪些媒体请求」暴露出来，区分「没看到」和「识别丢了」
            if (flat.length === 0) {
                const seen = [...new Set(debugRecent.map(d => d.url))];
                const orphans = [...new Set((res.orphans || []).map(d => d.url))];
                const all = seen.concat(orphans.filter(u => !seen.includes(u)));

                if (all.length > 0) {
                    const first = all[0].length > 70 ? all[0].slice(0, 70) + '…' : all[0];
                    showStatus(`未识别到播放列表 · 最近 ${all.length} 个媒体请求，例如 ${first}`, 'error');
                    statusDiv.title = all.slice(0, 6).join('\n');
                } else {
                    showStatus('未检测到视频链接 · 打开视频并播放后重试', 'error');
                }
                return;
            }

            activeTabIdCache = await getActiveTabId();
            sourceGroups = buildSourceGroups(flat);
            sourceGroups.sort((a, b) => b.lastSeen - a.lastSeen);

            // 只校验最近的若干个来源：历史条目再多，打开 popup 也不该变慢
            const evaluated = sourceGroups.slice(0, MAX_SOURCE_GROUPS);
            const videos = await collectVideos(evaluated.flatMap(g => g.entries));

            if (videos.length === 0) {
                const lastError = await takeLastError();
                if (lastError) {
                    showStatus(`未检测到可用链接，上次下载失败：${lastError.error}`, 'error');
                } else {
                    showStatus(`捕获到 ${flat.length} 条链接，但都没解析成视频（播放列表可能已过期，刷新页面后重试）`, 'error');
                    statusDiv.title = flat.slice(0, 6).map(e => e.url).join('\n');
                }
                return;
            }

            const tabInfo = await loadTabInfo([...new Set(videos.map(v => v.tabId))]);
            tabInfoCache = tabInfo;

            const result = videos.map(v => {
                const source = sourceGroups.find(g => g.tabId === v.tabId && g.origin === (v.pageUrl || ''))
                    || { origin: v.pageUrl || '', title: '', closed: false };
                // 名称只认条目自己的标题快照：组的标题是「第一个页面」的，
                // 用它会让同站其它视频都叫同一个名字（就是「老的视频名称」）
                const baseName = v.title || hostFallbackName(source.origin);

                return {
                    ...v,
                    sourceKey: `${v.tabId}|${source.origin}`,
                    sourceOrigin: source.origin,
                    sourceClosed: !!source.closed,
                    baseName,
                    mediaKey: mediaKeyFor(v.url),
                    baseStatus: 'available',
                    status: 'available',
                    errorMessage: '',
                    percentage: 0,
                    // 分片还在被请求的时间：判断「哪个视频正在看」
                    lastActivity: (activityByTab.get(v.tabId) || {})[idToken(v.url)] || 0
                };
            });

            composeDisplayNames(result);

            allItems = result;
            history = await loadHistoryCache();
            await loadThumbCache();
            applyThumbCache(result);
            applyHistoryToItems();
            updateHistoryLink();
            currentVideoUrl = pickCurrentVideoUrl(result);
            expandOthers = false;
            renderVideoList();
            // 队列快照可能早于 allItems 建好就回来了，这里补应用一次（含空队列）
            applyQueueState(queueList);
            updateGlobalProgress(queueList);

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

    function clearListDom() {
        videoListDiv.innerHTML = '';
        videoInfoDiv.classList.add('hidden');
    }

    async function getActiveTabId() {
        try {
            const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
            return tabs[0]?.id || 0;
        } catch {
            return 0;
        }
    }

    // 后台下载失败时写入的最近一次错误（popup 关着也能看到）
    /** @returns {Promise<{error?: string, at?: number}|null>} */
    async function takeLastError() {
        try {
            const data = await chrome.storage.session.get(KEYS.LAST_ERROR);
            const lastError = /** @type {{error?: string, at?: number}|null} */ (data[KEYS.LAST_ERROR]);
            if (!lastError) return null;
            await chrome.storage.session.remove(KEYS.LAST_ERROR);
            const fresh = Date.now() - (lastError.at || 0) < 10 * 60 * 1000;
            return fresh ? lastError : null;
        } catch {
            return null;
        }
    }

    // 校验、分组与合并逻辑在文件底部（顶层函数，便于单元测试）

    // ========== UI Rendering ==========
    // 默认：当前来源 + 当前视频；其它来源折叠、当前来源内可切换「看全部视频」
    function renderVideoList() {
        const groups = groupItemsBySource(allItems);
        const primaryKeys = new Set(planPrimaryGroupKeys(groups, activeTabIdCache));

        // 下钻中被钻的组没了（下载完 / 手动删完）→ 自动退回主列表
        if (drillKey && !groups.some(g => g.key === drillKey)) drillKey = null;

        if (drillKey) {
            showDrillView(groups.find(g => g.key === drillKey));
            updateCountAndToggles(groups, primaryKeys);
            loadThumbsForVisible().catch(() => {});
            return;
        }

        const visible = [];
        const totals = new Map();
        for (const group of groups) {
            totals.set(group.key, group.items.length);
            const isPrimary = primaryKeys.has(group.key);
            if (!isPrimary && !expandOthers) continue;
            visible.push(...filterGroupItems(group, isPrimary));
        }

        // 在途/合成行始终显示（页面已切走也要能取消）
        for (const item of allItems) {
            if (visible.includes(item)) continue;
            if (item.synthetic || isInFlightStatus(item.status)) visible.push(item);
        }

        showAllVideos(visible, totals);
        updateCountAndToggles(groups, primaryKeys);

        // 渲染之后再补缩略图，失败就保持占位
        loadThumbsForVisible().catch(() => {});
    }

    function filterGroupItems(group, isPrimary) {
        if (!onlyCurrentVideo) return group.items;

        if (isPrimary) {
            const current = group.items.find(i => i.url === currentVideoUrl);
            return current ? [current] : group.items.slice(0, 1);
        }

        // 其它来源同样只显示一条：否则同一个页面在这里会摊成好几行，
        // 而它在自己的标签页里只占一行（用户会以为重复了）
        const best = pickRepresentative(group.items);
        return best ? [best] : [];
    }

    function updateCountAndToggles(groups, primaryKeys) {
        const otherGroups = groups.filter(g => !primaryKeys.has(g.key));
        const primaryItems = groups
            .filter(g => primaryKeys.has(g.key))
            .reduce((n, g) => n + g.items.length, 0);

        document.getElementById('videoCountText').textContent =
            `共 ${allItems.length} 个视频 · ${groups.length} 个来源`;

        const othersLink = document.getElementById('toggleAllLink');
        if (otherGroups.length === 0) {
            othersLink.classList.add('hidden');
        } else {
            othersLink.classList.remove('hidden');
            othersLink.textContent = expandOthers
                ? '收起其它来源'
                : `其它来源 ${otherGroups.length} 个`;
        }

        const currentLink = document.getElementById('toggleCurrentLink');
        if (primaryItems <= 1) {
            currentLink.classList.add('hidden');
        } else {
            currentLink.classList.remove('hidden');
            currentLink.textContent = onlyCurrentVideo ? '看全部视频' : '只看当前视频';
        }
    }

    function showAllVideos(items, totals) {
        videoListDiv.innerHTML = '';

        const groups = new Map();
        for (const item of items) {
            const key = item.sourceKey || `${item.tabId}|${item.pageUrl || ''}`;
            if (!groups.has(key)) {
                groups.set(key, {
                    key,
                    origin: item.sourceOrigin || item.pageUrl || '',
                    closed: !!item.sourceClosed,
                    items: []
                });
            }
            groups.get(key).items.push(item);
        }

        let globalIndex = 0;
        for (const group of groups.values()) {
            const label = document.createElement('div');
            label.className = 'source-label';
            label.title = group.origin;
            const name = group.origin ? extractDomain(group.origin) : '下载任务（页面已切走）';
            const total = (totals && totals.get(group.key)) || group.items.length;
            const drillable = canDrill(total, group.items.length);
            label.innerHTML = `<span class="source-icon">📄</span> ${escapeHtml(name)} · ${total} 个视频${group.closed ? '（已关闭）' : ''}`;

            if (drillable) {
                // 有被折叠的条目 → 可下钻，进入该组详情层
                label.classList.add('drillable');
                label.setAttribute('role', 'button');
                label.tabIndex = 0;
                label.appendChild(Object.assign(document.createElement('span'), {
                    className: 'drill-arrow',
                    textContent: '›'
                }));
                const enter = () => {
                    drillKey = group.key;
                    renderVideoList();
                };
                label.addEventListener('click', enter);
                label.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        enter();
                    }
                });
            }

            videoListDiv.appendChild(label);

            const list = document.createElement('div');
            list.className = 'url-list';

            for (const item of group.items) {
                globalIndex++;
                const el = createItemDom(item, globalIndex);
                item.dom = el;
                list.appendChild(el);
            }

            videoListDiv.appendChild(list);
        }

        videoInfoDiv.classList.remove('hidden');
    }

    // 下钻详情层：该来源的全部条目
    function showDrillView(group) {
        videoListDiv.innerHTML = '';

        const head = document.createElement('div');
        head.className = 'drill-header';

        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'drill-back';
        back.textContent = '← 返回';
        back.addEventListener('click', () => {
            drillKey = null;
            renderVideoList();
        });

        const name = group.origin ? extractDomain(group.origin) : '下载任务（页面已切走）';
        const title = document.createElement('span');
        title.className = 'drill-title';
        title.textContent = `📄 ${name} · ${group.items.length} 个视频${group.closed ? '（已关闭）' : ''}`;

        head.appendChild(back);
        head.appendChild(title);
        videoListDiv.appendChild(head);

        const list = document.createElement('div');
        list.className = 'url-list';

        sortByRecency(group.items).forEach((item, i) => {
            const el = createItemDom(item, i + 1);
            item.dom = el;
            list.appendChild(el);
        });

        videoListDiv.appendChild(list);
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
                <span class="item-thumb-slot"></span>
                <div class="url-text-container">
                    <div class="item-title" title="${escapeHtml(item.displayName || item.url)}">${escapeHtml(item.displayName || item.url)}</div>
                    <div class="item-meta">
                        ${item.duration !== '未知' ? `<span class="video-duration">时长: ${item.duration}</span>` : ''}
                        ${resolutionLabel(item.url) ? `<span class="video-duration">${resolutionLabel(item.url)}</span>` : ''}
                        <span class="item-status ${item.status}">${escapeHtml(statusLabel(item, queueList))}</span>
                        ${item.needsProxy ? '<span class="proxy-tag" title="扩展直连被拒，下载时会改走页面上下文">受限</span>' : ''}
                        ${item.hasSeparateAudio ? '<span class="audio-tag" title="该源把音轨单独提供，下载结果为无声视频">音轨分离</span>' : ''}
                        ${item.encrypted ? '<span class="proxy-tag" title="HLS AES-128 加密，下载时会自动解密">加密</span>' : ''}
                    </div>
                    <div class="item-error hidden">
                        <span class="item-error-text"></span>
                        <button class="item-retry hidden" type="button">重新下载</button>
                    </div>
                </div>
                <div class="item-actions">
                    <button class="btn-item btn-dl" title="下载">⬇</button>
                    <button class="btn-item btn-pause hidden" title="暂停" aria-label="暂停">⏸</button>
                    <button class="btn-item btn-del" title="删除">✕</button>
                </div>
            </div>
        `;

        // 事件绑定
        el.querySelector('.btn-dl').addEventListener('click', (e) => {
            e.stopPropagation();
            startDownload(item);
        });
        el.querySelector('.btn-pause').addEventListener('click', (e) => {
            e.stopPropagation();
            togglePause(item);
        });
        el.querySelector('.item-retry').addEventListener('click', (e) => {
            e.stopPropagation();
            startDownload(item);
        });
        el.querySelector('.btn-del').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteUrl(item);
        });

        updateItemButtons(el, item);
        renderThumbInto(el.querySelector('.item-thumb-slot'), item);

        return el;
    }

    // src 用属性赋值（不拼 HTML），error 监听在设 src 之前挂上
    function renderThumbInto(slot, item) {
        if (!slot) return;
        slot.textContent = '';

        const thumb = item && item.thumb;
        if (!thumb || !thumb.src) {
            const placeholder = document.createElement('span');
            placeholder.className = 'item-thumb placeholder';
            placeholder.setAttribute('aria-hidden', 'true');
            slot.appendChild(placeholder);
            return;
        }

        const img = document.createElement('img');
        img.className = 'item-thumb';
        img.alt = '';
        img.setAttribute('aria-hidden', 'true');
        img.draggable = false;
        img.addEventListener('error', () => {
            item.thumb = null;   // 破图（常见于防盗链的 poster）→ 退回占位
            renderThumbInto(slot, item);
        }, { once: true });
        img.src = thumb.src;
        slot.appendChild(img);
    }

    function applyThumb(item) {
        if (!item || !item.dom) return;
        renderThumbInto(item.dom.querySelector('.item-thumb-slot'), item);
    }

    // 渲染之后异步补图：不阻塞检测；标签页没有接收端就保持占位
    async function loadThumbsForVisible() {
        const targets = new Map();
        for (const item of allItems) {
            if (item.thumb || item.synthetic) continue;
            if (thumbAttempted.has(item.mediaKey)) continue;
            const tabId = proxyTabIdFor(item, tabInfoCache);
            if (!tabId) continue;
            if (!targets.has(tabId)) targets.set(tabId, []);
            targets.get(tabId).push(item);
        }

        for (const items of targets.values()) {
            for (const item of items) thumbAttempted.add(item.mediaKey);
        }
        if (targets.size === 0) return;

        await Promise.allSettled([...targets.entries()].map(async ([tabId, items]) => {
            const thumbs = await requestThumbs(tabId);
            if (!thumbs || thumbs.length === 0) return;

            const assigned = planThumbs(items, thumbs, currentVideoUrl);
            const fresh = [];
            for (const item of items) {
                const thumb = assigned.get(item.url);
                if (!thumb) continue;
                item.thumb = thumb;
                applyThumb(item);
                fresh.push({ mediaKey: item.mediaKey, thumb });
            }
            persistThumbs(fresh);
        }));
    }

    async function requestThumbs(tabId) {
        try {
            const res = await Promise.race([
                // 注入到所有 frame：跨域 iframe 里的播放器也能拿到
                chrome.scripting.executeScript({
                    target: { tabId, allFrames: true },
                    func: collectThumbsInFrame
                }),
                new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1500))
            ]);

            const thumbs = [];
            for (const frame of (res || [])) {
                if (frame && Array.isArray(frame.result)) thumbs.push(...frame.result);
            }
            return thumbs.slice(0, 12);   // 跨 frame 汇总后限流
        } catch {
            return null;   // 无权限 / 页面不可注入 / 超时 —— 不重试
        }
    }

    function refreshItemDom(item) {
        const el = item.dom;
        if (!el) return;

        el.dataset.status = item.status;

        const statusEl = el.querySelector('.item-status');
        if (statusEl) {
            statusEl.className = 'item-status ' + item.status;
            statusEl.textContent = statusLabel(item, queueList);
            statusEl.title = item.status === 'paused'
                ? '最多暂停 20 分钟；继续或取消后可下载其它视频'
                : '';
        }

        // 失败/中断：行内给一行原因 + 显式的「重新下载」入口
        const errEl = el.querySelector('.item-error');
        if (errEl) {
            const failed = item.status === 'failed' || item.status === 'interrupted';
            const errText = errEl.querySelector('.item-error-text');
            const retryBtn = errEl.querySelector('.item-retry');
            if (errText) errText.textContent = failed ? (item.errorMessage || '下载未完成') : '';
            errEl.title = failed ? (item.errorMessage || '') : '';
            errEl.classList.toggle('hidden', !failed);
            if (retryBtn) retryBtn.classList.toggle('hidden', !failed);
        }

        updateItemButtons(el, item);
    }

    // 按钮：在途 → 取消；已下载 → 重新下载；失败 → 重试；active/paused → 暂停/继续
    function updateItemButtons(el, item) {
        const inFlight = item.status === 'active' || item.status === 'queued' ||
            item.status === 'cancelling' || item.status === 'paused';

        const dlBtn = el.querySelector('.btn-dl');
        if (dlBtn) {
            if (inFlight) {
                dlBtn.textContent = '⏹';
                dlBtn.title = '取消';
            } else {
                dlBtn.textContent = '⬇';
                dlBtn.title = item.status === 'downloaded' ? '重新下载'
                    : (item.status === 'failed' || item.status === 'interrupted') ? '重试' : '下载';
            }
            dlBtn.disabled = item.status === 'unsupported' || item.status === 'saving';
            // 暂停中取消：第一次点击只把按钮置为「确认取消」，避免误丢进度
            dlBtn.classList.toggle('armed', !!(item.cancelArmed && inFlight));
            if (item.cancelArmed && inFlight) {
                dlBtn.textContent = '✕';
                dlBtn.title = '确认取消（会丢弃已下载进度）';
            }
        }

        const pauseBtn = el.querySelector('.btn-pause');
        if (pauseBtn) {
            const visible = item.status === 'active' || item.status === 'paused';
            const preparing = item.status === 'active' && item.phase === 'preparing';
            pauseBtn.classList.toggle('hidden', !visible);
            pauseBtn.textContent = item.status === 'paused' ? '▶' : '⏸';
            pauseBtn.title = item.status === 'paused' ? '继续'
                : (preparing ? '正在获取播放列表，稍后可暂停' : '暂停');
            pauseBtn.setAttribute('aria-label', pauseBtn.title);
            pauseBtn.disabled = preparing || item.status === 'cancelling' || item.status === 'saving';
        }
    }

    // ========== Actions ==========
    function clearCancelArm(item) {
        if (item.cancelArmTimer) {
            clearTimeout(item.cancelArmTimer);
            item.cancelArmTimer = null;
        }
        item.cancelArmed = false;
    }

    // 暂停中的任务已经下了不少数据，取消前要求二次确认
    function armCancel(item) {
        clearCancelArm(item);
        item.cancelArmed = true;
        refreshItemDom(item);
        item.cancelArmTimer = setTimeout(() => {
            item.cancelArmed = false;
            item.cancelArmTimer = null;
            refreshItemDom(item);
        }, 3000);
    }

    async function startDownload(item) {
        if (item.status === 'unsupported') {
            showStatus('该视频暂不支持下载（加密流或 BYTERANGE 清单）', 'error');
            return;
        }

        // 在途任务（含暂停）→ 取消
        if (item.status === 'active' || item.status === 'queued' ||
            item.status === 'cancelling' || item.status === 'paused') {
            if (item.status === 'paused' && !item.cancelArmed) {
                armCancel(item);
                showStatus('再点一次「取消」确认：会丢弃已下载进度', 'info');
                return;
            }
            clearCancelArm(item);
            const res = await chrome.runtime
                .sendMessage({ action: MSG.cancelDownload, taskId: item.taskId || item.url })
                .catch(() => null);
            if (res?.success === false) showStatus(res.error || '取消失败', 'error');
            else showStatus('已取消下载', 'info');
            await refreshQueueState();
            return;
        }

        try {
            item.sessionCancelled = false;
            clearCancelArm(item);
            // 跨站/页面已切走时不能用当前页面做代理，传 0 让后台只走直连
            const tabId = proxyTabIdFor(item, tabInfoCache);
            // 显示什么名字就存成什么名字
            const videoName = item.baseName || await getDefaultVideoName(item);

            const res = await chrome.runtime.sendMessage({
                action: MSG.downloadM3U8,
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
                const blockedByPaused = queueList.some(t => t.status === 'paused');
                showStatus(blockedByPaused
                    ? '已加入队列：暂停中的下载占用下载位，继续或取消它后才会开始'
                    : '下载已加入队列',
                    blockedByPaused ? 'info' : 'success');
            }
        } catch (e) {
            item.baseStatus = 'failed';
            item.errorMessage = e.message;
            item.status = resolveStatus(item, queueByKey);
            refreshItemDom(item);
            showStatus('启动下载失败: ' + e.message, 'error');
        }
    }

    async function togglePause(item) {
        if (item.status !== 'active' && item.status !== 'paused') return;

        clearCancelArm(item);
        const pausing = item.status === 'active';
        try {
            const res = await chrome.runtime.sendMessage({
                action: pausing ? MSG.pauseDownload : MSG.resumeDownload,
                taskId: item.taskId || item.url
            });
            if (res?.success === false) {
                showStatus(res.error || (pausing ? '暂停失败' : '继续失败'), 'error');
            } else {
                showStatus(pausing ? '已暂停下载' : '已继续下载', 'info');
            }
            // 任务可能已不在队列（后台被回收）：以 SW 的队列 + 历史为准重绘
            await refreshQueueState();
        } catch (e) {
            showStatus('操作失败: ' + e.message, 'error');
            await refreshQueueState();
        }
    }

    async function deleteUrl(item) {
        try {
            clearCancelArm(item);
            const inFlight = item.status === 'active' || item.status === 'queued' ||
                item.status === 'cancelling' || item.status === 'paused';
            if (inFlight) {
                // 先取消再删行，避免「行没了但还在后台下载」
                await chrome.runtime
                    .sendMessage({ action: MSG.cancelDownload, taskId: item.taskId || item.url })
                    .catch(() => {});
            }
            await chrome.runtime.sendMessage({
                action: MSG.deleteDetectedUrl,
                // 按 mediaKey 跨标签页删：同一视频的码率/音轨副本要一起走，否则下次打开会复活
                mediaKey: item.mediaKey || mediaKeyFor(item.url),
                targetUrl: item.url
            });
            // 从列表中移除同一视频的所有副本
            const key = item.mediaKey || mediaKeyFor(item.url);
            allItems = allItems.filter(i => (i.mediaKey || mediaKeyFor(i.url)) !== key);
            if (currentVideoUrl === item.url) {
                currentVideoUrl = pickCurrentVideoUrl(allItems);
            }
            renderVideoList();
            if (allItems.length === 0) {
                showStatus('已清空所有视频链接', 'info');
            }
        } catch {}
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

// 有被折叠的条目才可下钻
function canDrill(total, shown) {
    return Number(total) > Number(shown);
}

// 详情层排序：最近活动 > 最近捕获
function sortByRecency(items) {
    return (items || []).slice().sort((a, b) =>
        ((b.lastActivity || 0) - (a.lastActivity || 0)) ||
        ((b.lastSeen || 0) - (a.lastSeen || 0))
    );
}

// 组内最有代表性的一条：最近活动优先，没有活动就看最近捕获
function pickRepresentative(items) {
    if (!items || items.length === 0) return null;
    return sortByRecency(items)[0];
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

const AUDIO_SEGMENT_RE = /^(mp4a|audio|aac|opus|mp3|heaac)$/i;

const MAX_VALIDATE_PER_GROUP = 3;
const VALIDATE_CONCURRENCY = 6;

// 路径里带 mp4a / audio / aac 这类目录段 → 音轨清单
function isAudioPath(url) {
    try {
        const segs = new URL(url).pathname.split('/').filter(Boolean);
        return segs.slice(0, -1).some(s => AUDIO_SEGMENT_RE.test(s));
    } catch {
        return false;
    }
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
        if (q.status === 'paused') return 'paused';
        if (q.status === 'queued') return 'queued';
        if (q.status === 'cancelling') return 'cancelling';
    }
    return item.baseStatus || 'available';
}

// 相对时间：给「上次失败」这类历史状态用
function formatRelativeTime(ts, now = Date.now()) {
    if (!ts) return '';
    const diff = Math.max(0, now - ts);
    const min = Math.floor(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return `${min} 分钟前`;
    const hours = Math.floor(min / 60);
    if (hours < 24) return `${hours} 小时前`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days} 天前`;
    const months = Math.floor(days / 30);
    return months < 12 ? `${months} 个月前` : `${Math.floor(months / 12)} 年前`;
}

function statusLabel(item, queue) {
    switch (item.status) {
        case 'unsupported': return '暂不支持';
        case 'saving': return '正在保存…';
        case 'active': return item.phase === 'preparing'
            ? '准备中…'
            : `下载中 ${item.percentage || 0}%`;
        case 'paused': return `已暂停 ${item.percentage || 0}%`;
        case 'queued': {
            const queued = (queue || []).filter(t => t.status === 'queued');
            const idx = queued.findIndex(t => t.mediaKey === item.mediaKey);
            return idx >= 0 ? `排队中 #${idx + 1}` : '排队中';
        }
        case 'cancelling': return '取消中…';
        case 'interrupted': return '已中断';
        case 'failed': {
            // 本会话里刚失败的叫「下载失败」；从下载历史带出来的是「上次失败 · N 前」
            if (item.sessionFailed) return '下载失败';
            const when = item.historyAt ? formatRelativeTime(item.historyAt) : '';
            return when ? `上次失败 · ${when}` : '下载失败';
        }
        case 'downloaded': return item.live ? '已下载（直播）' : '已下载';
        default: return item.sessionCancelled ? '已取消' : '可下载';
    }
}

// 终态 → 新的 baseStatus。取消不改变原有底色
function nextBaseStatus(currentBase, outcome, error) {
    if (outcome === 'downloaded') return { baseStatus: 'downloaded', errorMessage: '' };
    if (outcome === 'failed') return { baseStatus: 'failed', errorMessage: error || '' };
    if (outcome === 'interrupted') return { baseStatus: 'interrupted', errorMessage: error || '' };
    return { baseStatus: currentBase, errorMessage: '' };
}

const MAX_SOURCE_GROUPS = 12;

function isInFlightStatus(status) {
    return status === 'active' || status === 'paused' ||
        status === 'queued' || status === 'cancelling' || status === 'saving';
}

// 未校验的条目先按 (tabId, origin) 归组；来源是「每个 URL 自己的站」
function buildSourceGroups(flat) {
    const map = new Map();
    for (const entry of flat) {
        const origin = entry.origin || entry.pageUrl || '';
        const key = `${entry.tabId}|${origin}`;
        let group = map.get(key);
        if (!group) {
            group = {
                key,
                tabId: entry.tabId,
                origin,
                title: entry.title || '',
                closed: !!entry.closed,
                entries: [],
                lastSeen: 0
            };
            map.set(key, group);
        }
        group.entries.push(entry);
        group.lastSeen = Math.max(group.lastSeen, entry.lastSeen || 0, entry.order || 0);
        if (!group.title && entry.title) group.title = entry.title;
        if (entry.closed) group.closed = true;
    }
    return [...map.values()];
}

function groupItemsBySource(items) {
    const map = new Map();
    for (const item of items) {
        const key = item.sourceKey || `${item.tabId}|${item.pageUrl || ''}`;
        let group = map.get(key);
        if (!group) {
            group = {
                key,
                tabId: item.tabId,
                origin: item.sourceOrigin || item.pageUrl || '',
                closed: !!item.sourceClosed,
                items: [],
                lastSeen: 0
            };
            map.set(key, group);
        }
        group.items.push(item);
        group.lastSeen = Math.max(group.lastSeen, item.lastSeen || 0, item.lastActivity || 0);
    }
    return [...map.values()];
}

// 主视图：当前标签页的来源；当前页没有视频时展开最近的一个来源
function planPrimaryGroupKeys(groups, activeTabId) {
    const current = groups.filter(g => g.tabId === activeTabId);
    if (current.length > 0) return current.map(g => g.key);
    if (groups.length === 0) return [];
    return [groups.slice().sort((a, b) => b.lastSeen - a.lastSeen)[0].key];
}

// 跨站 / 页面已切走时不能用这个 tab 做代理（Referer、Origin 都会错），返回 0 让后台退回直连
function proxyTabIdFor(item, tabInfo) {
    const info = tabInfo && tabInfo.get(item.tabId);
    if (!info || !info.url) return 0;
    try {
        return new URL(info.url).origin === (item.sourceOrigin || '') ? item.tabId : 0;
    } catch {
        return 0;
    }
}

// ========== 缩略图匹配 ==========
const THUMB_DURATION_TOLERANCE = 1.5;

function isSafePosterUrl(value) {
    if (!value || typeof value !== 'string') return false;
    if (/^data:image\//i.test(value)) return true;
    return /^https:\/\//i.test(value);
}

function resolutionPair(url) {
    try {
        const m = new URL(url).pathname.match(RESOLUTION_RE);
        return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
    } catch {
        return null;
    }
}

function thumbDurationMatches(thumb, item) {
    return Number.isFinite(item.durationSec) && item.durationSec > 0 &&
        Math.abs(thumb.duration - item.durationSec) <= THUMB_DURATION_TOLERANCE;
}

// 分辨率距离：只作为「同一时长下谁更像」的排序依据，不再拿来否决
function resolutionDistance(thumb, url) {
    const target = resolutionPair(url);
    if (!target || !thumb.w || !thumb.h) return 0;   // 信息不足就不参与区分

    const direct = Math.abs(target.w - thumb.w) + Math.abs(target.h - thumb.h);
    const swapped = Math.abs(target.w - thumb.h) + Math.abs(target.h - thumb.w);
    return Math.min(direct, swapped);
}

// 参数形式 / 无扩展名的播放列表，例如 .../video?format=m3u8
function looksLikePlaylistUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /\.(m3u8|m3u)([?#]|$)/i.test(url) || /[?&=_-]m3u8(?:[?&#=_-]|$)/i.test(url);
}

function toThumb(thumb) {
    return thumb.dataUrl
        ? { src: thumb.dataUrl, kind: 'frame' }
        : { src: thumb.posterUrl, kind: 'poster' };
}

// 宁占位不错配：当前视频优先绑定；其余要求「时长 + 分辨率」双匹配且唯一，并列即放弃
function planThumbs(items, thumbs, currentVideoUrl) {
    const out = new Map();

    const usable = (thumbs || []).filter(t =>
        t && Number.isFinite(t.duration) && t.duration > 0 &&
        (t.readyState === undefined || t.readyState >= 2) &&
        (t.area === undefined || t.area > 0) &&
        (t.dataUrl || isSafePosterUrl(t.posterUrl))
    );
    if (usable.length === 0) return out;

    const usedThumbs = new Set();

    // 1) 当前正在看的视频：只按时长绑定（播放器的实际分辨率常与清单里的最高档不同，
    //    在这里用分辨率否决会把正在播的那一行也变成占位）
    const currentItem = items.find(i => i.url === currentVideoUrl);
    if (currentItem) {
        const ordered = usable.slice().sort((a, b) =>
            (a.paused ? 1 : 0) - (b.paused ? 1 : 0) || (b.area || 0) - (a.area || 0)
        );
        const playing = ordered.find(t => thumbDurationMatches(t, currentItem));
        if (playing) {
            out.set(currentItem.url, toThumb(playing));
            usedThumbs.add(playing);
        }
    }

    // 2) 其余行：时长是硬条件；分辨率只在时长相同的情况下用来排序，不再否决
    const pairs = [];
    for (const item of items) {
        if (out.has(item.url)) continue;
        if (!Number.isFinite(item.durationSec) || item.durationSec <= 0) continue;
        for (const thumb of usable) {
            if (usedThumbs.has(thumb)) continue;
            if (!thumbDurationMatches(thumb, item)) continue;

            pairs.push({
                item,
                thumb,
                diff: Math.abs(thumb.duration - item.durationSec),
                resDist: resolutionDistance(thumb, item.url)
            });
        }
    }
    pairs.sort((a, b) => a.diff - b.diff || a.resDist - b.resDist);

    const assignedItems = new Set();
    for (const pair of pairs) {
        if (assignedItems.has(pair.item.url) || usedThumbs.has(pair.thumb)) continue;

        // 同分且争用同一 item 或同一 thumb → 无法判断，双方都占位
        const ambiguous = pairs.some(p =>
            p !== pair && p.diff === pair.diff && p.resDist === pair.resDist &&
            !assignedItems.has(p.item.url) && !usedThumbs.has(p.thumb) &&
            (p.thumb === pair.thumb || p.item === pair.item)
        );
        if (ambiguous) continue;

        assignedItems.add(pair.item.url);
        usedThumbs.add(pair.thumb);
        out.set(pair.item.url, toThumb(pair.thumb));
    }

    return out;
}

// 注入到每个 frame 里跑：必须是自包含函数（会 toString 序列化，不能引用外部变量）
function collectThumbsInFrame() {
    const MAX = 8;
    const WIDTH = 160;
    const QUALITY = 0.7;

    const out = [];
    let canvas = null;

    const safePoster = (value) => {
        if (!value || typeof value !== 'string') return null;
        if (/^data:image\//i.test(value)) return value;
        try {
            const u = new URL(value, document.baseURI);
            return u.protocol === 'https:' ? u.href : null;
        } catch {
            return null;
        }
    };

    const videos = Array.prototype.slice.call(document.querySelectorAll('video'), 0, MAX);

    for (const video of videos) {
        const duration = Number(video.duration);
        if (!Number.isFinite(duration) || duration <= 0) continue;

        const rect = video.getBoundingClientRect();
        const base = {
            duration,
            w: video.videoWidth || 0,
            h: video.videoHeight || 0,
            paused: !!video.paused,
            readyState: video.readyState || 0,
            area: Math.max(0, rect.width * rect.height)
        };

        let dataUrl = null;
        try {
            if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
                const height = Math.max(1, Math.round(WIDTH * video.videoHeight / video.videoWidth));
                if (!canvas) canvas = document.createElement('canvas');
                canvas.width = WIDTH;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                if (ctx) {
                    ctx.drawImage(video, 0, 0, WIDTH, height);
                    dataUrl = canvas.toDataURL('image/jpeg', QUALITY);
                }
            }
        } catch {
            dataUrl = null;   // 跨域污染 canvas
        }

        if (dataUrl) {
            out.push(Object.assign({}, base, { dataUrl }));
        } else {
            const poster = safePoster(video.poster);
            if (poster) out.push(Object.assign({}, base, { posterUrl: poster }));
        }
    }

    return out;
}

// 缩略图缓存裁剪：按写入时间保留最近 N 条
function pruneThumbCache(cache, max) {
    const entries = Object.entries(cache || {})
        .filter(([, entry]) => entry && entry.src)
        .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
        .slice(0, max);
    return Object.fromEntries(entries);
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

// master 本身没有片段：取一个子清单算时长，失败就保持 0（界面退回「主播放列表」）
async function fetchVariantDurationSec(url) {
    try {
        const response = await fetch(url, {
            method: 'GET',
            credentials: 'include',
            redirect: 'follow',
            signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) return 0;

        const text = await response.text();
        if (!text.includes('#EXTM3U')) return 0;

        return parseDurationSeconds(text.split('\n').map(l => l.trim()));
    } catch {
        return 0;
    }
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
    const variantUrls = isMaster ? collectVariantUrls(lines, base) : [];
    let durationSec = parseDurationSeconds(lines);

    // master 自己没有 EXTINF：取一个子清单算时长（同一视频的各个变体时长相同）
    if (isMaster && durationSec === 0 && variantUrls.length > 0) {
        durationSec = await fetchVariantDurationSec(variantUrls[0]);
    }

    const encrypted = /#EXT-X-KEY:[^\n]*METHOD=AES-128/i.test(text);
    const unsupported = /#EXT-X-BYTERANGE:/i.test(text) ||
        /#EXT-X-KEY:[^\n]*METHOD=(?!NONE|AES-128)/i.test(text) ||
        /#EXT-X-KEY:[^\n]*KEYFORMAT="?(?!identity)/i.test(text);

    return {
        valid: true,
        duration: durationSec > 0 ? formatDuration(durationSec) : null,
        durationSec,
        isMaster,
        variantUrls,
        audioUrls: isMaster ? collectAudioUrls(lines, base) : [],
        audioOnly: !isMaster && detectAudioOnly(lines, base),
        encrypted,
        // 下载器不支持的形态：提前标出来，不要让用户反复下载必然失败
        unsupported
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
    // master 自己可能和它的变体同路径、只差 query（normalizeVideoUrl 会抹掉 query），
    // 这时 master 会被自己的子流列表误删 —— 保留 master，只删子流
    return entries.filter(entry => entry.isMaster || !childKeys.has(normalizeVideoUrl(entry.url)));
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
        const key = mediaKeyFor(entry.url);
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
            if (info.definitive) {
                // 网络捕获到、URL 明确是播放列表的条目：校验失败（签名过期 / 需要 Referer）时
                // 不要静默消失，降级成「受限」让用户去尝试
                if (!looksLikePlaylistUrl(cand.url)) continue;
                info.needsProxy = true;
            }
            chosen = {
                url: cand.url,
                tabId: cand.tabId || 0,
                pageUrl: cand.pageUrl || '',
                title: cand.title || '',
                order: cand.order || 0,
                duration: info.duration || (info.isMaster ? '主播放列表' : '未知'),
                durationSec: info.durationSec || 0,
                isMaster: !!info.isMaster,
                needsProxy: !!info.needsProxy,
                variantUrls: info.variantUrls || [],
                audioUrls: info.audioUrls || [],
                audioOnly: !!info.audioOnly || isAudioPath(cand.url),
                encrypted: !!info.encrypted,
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

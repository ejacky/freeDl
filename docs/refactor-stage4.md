# 阶段 4 重构方案（供参考）

> 状态：**方案文档，尚未实施**。本轮只整理文档，不改代码。
> 结论来源：一次独立评审（read-only 通读源码并实际运行测试）后的修订版。

---

## 1. 背景

### 代码规模

| 文件 | 行数 | 说明 |
|---|---|---|
| `background.js` | 约 1195 | Service Worker：检测、队列、传输、历史、解析、消息分发 |
| `popup.js` | 约 1580 | 弹窗：编排、校验、渲染、缩略图、下钻 |
| `shared/*` | 约 400 | `m3u8` / `url` / `base64` / `protocol` / `keys` / `media-key`，纯逻辑，可 `require` |
| `offscreen.js` | 约 316 | 分片下载、AES-128 解密、Blob 组装 |
| `content.js` | 约 69 | 页面上下文取流 |

### 关键数字（实测）

- **17 个模块级可变状态**：`detectedUrls`、`tabTopOrigin`、`closedTabs`、`mediaActivity`、`recentMedia`、`orphanMedia`、`titleByKey`、`pendingTitles`、`downloadQueue`、`progressPort`、`historyCache`、`historyChain`、`flushTimer`、`flushChain`、`detectReady`、`taskSeq`、`offscreenDocument`
- **24 个 `chrome.*` API**，跨 `runtime / storage / tabs / downloads / webRequest / action / offscreen`
- **8 个启动期监听器**：`webRequest` ×3、`runtime.onMessage` ×2、`tabs.onRemoved`、`runtime.onConnect`、`runtime.onSuspend`
  - 注意：`downloads.onChanged` 是在 `waitForDownload` 内动态注册/移除的
  - 注意：`storage.onChanged` 在 **popup**，不在 background

### 测试现状

| 文件 | 角色 |
|---|---|
| `test/harness.js`（273 行） | 手写 chrome stub；用 `vm` 加载 `shared/*` + `background.js`，末尾拼 `exportHook` 暴露 16 个内部符号 |
| `test/flow.test.js`（20 用例） | 下载状态机，直接摸内部符号 |
| `test/parse.test.js`（11 用例） | m3u8 解析，但**为了纯函数加载了整个 SW** |
| `test/popup.test.js`（40 用例） | popup 纯函数，vm + 按 html 顺序加载 |
| `test/dom.test.js`（3 用例） | happy-dom 渲染层 |
| `test/assets.test.js`（5 用例） | 结构守卫 |

`flow.test.js` 对内部符号的依赖：

| 符号 | 次数 |
|---|---|
| `startActualDownload` | 11 |
| `getAllDetectedUrls` | 6 |
| `getQueue` | 5 |
| `isM3u8Url` | 3 |
| `getDetected` | 2 |
| `cancelDownload` / `downloadM3U8Video` / `setQueue` | 各 1 |

另有 3 条**读源码文本**的断言（`createObjectURL`、数字数组传输 ×2）。

---

## 2. 评审推翻的三点

### 2.1 `settle(n)` 不能当完成屏障

`downloadM3U8` 处理器入队后立即 `sendResponse`，任务是 detached 的：

```js
if (task.status === 'active') startActualDownload(task).catch(() => {});
return { success: true, taskId: task.taskId };
```

而且 `notifyTaskFinished` 在任务**移出队列之前**就 `postMessage`；`recordHistory`、`persistQueue` 都是 fire-and-forget；`flushDetection` 还有 250ms 防抖。

**改成事件契约**：

| 信号 | 用途 |
|---|---|
| `taskFinished` | outcome / error / filename / live |
| `queueUpdate` | 最终队列（此时 taskFinished 已发生，但任务可能仍在队列） |
| `waitFor(predicate, timeout)` | 历史、`storage.session` 这类无信号的写入 |

`settle` 只保留为"等到事件后再让微任务跑一轮"的收尾，不作为断言依据。

### 2.2 `setQueue(q)` → 预置 `sessionData.queue` 不可行

`restoreQueue` 只把 `active/cancelling/saving` 的孤儿任务报成 `interrupted`，随后 `downloadQueue = []`。它**不会恢复 queued 任务**（已实测：预置后 `checkDownloadStatus` 仍为 `[]`）。

**改成**：取消/推进用例用**两次 `downloadM3U8` 消息**入队；`sessionData.queue` 只用于"SW 回收后孤儿任务记 interrupted"这个启动恢复用例。

### 2.3 不能直接给 classic SW 加 `module.exports`

- classic SW 里 `typeof module === 'undefined'`，不加 guard 会 ReferenceError，**SW 加载失败**
- 加 guard 后浏览器没事，但 Node `require` 会先死在顶层 `importScripts`
- 改成 `manifest.background.type = "module"` 则 `importScripts` 不可用，改动面远超本阶段

**改成拆文件**：`background.js` 保留为 thin bootstrap（classic），`background/core.js` 用 IIFE 包住并做双导出：

```js
(function (global) {
    function createBackground(deps) { /* 工厂 + 监听器注册 */ }
    global.FreeDlBackground = { createBackground };
})(globalThis);

if (typeof module === 'object' && module.exports) {
    module.exports = globalThis.FreeDlBackground;
}
```

---

## 3. 评审挖出的两个真 bug

### Bug A：`restoreQueue` 启动竞态（生产问题）

- **现象**：SW 刚醒时 popup 立刻发 `downloadM3U8` → 响应 `success: true` → `restoreQueue` 的 `finally` 执行 `downloadQueue = []` → 任务变成"幽灵下载"：界面显示已加入，取消/队列全失效
- **成因**：`restoreQueue()` 是文件末尾的异步调用，消息处理器不等它
- **现状**：`h.ready` 只等 5 个 tick，恰好把这个竞态藏住了
- **修法**：`createBackground` 同步返回 `{ ready }`，`ready = Promise.all([restoreDetection(), restoreQueue()])`；所有改队列的消息先 `await ready`
- **回归用例**：不 await `ready` 立刻发 `downloadM3U8`，断言任务没有被清掉

### Bug B：`details.documentUrl` 在真实 Chrome 里不存在

- **现象**：SPA（X）标题修复按 `documentUrl` 取缓存 key，但 `@types/chrome` 的 `WebRequestDetails` 只有 `documentId`，没有 `documentUrl`
- **影响**：真实浏览器里 `docUrl` 恒为空 → 退回按 `documentId` 取 key → **SPA 路由变化拿不到新标题**，之前那条修复可能一直在空转
- **为什么测试是绿的**：fake 里手动补了 `documentUrl` 字段
- **修法**：在 `chrome.tabs.get(tabId)` 回调里用 `tab.url` 补 `docUrl`
- **回归用例**：fake 只提供真实存在的字段（`documentId` / `initiator` / `tabId` / `url` / `type`），断言路由变化后标题跟着变

---

## 4. 执行顺序：A → B → C（D 可选）

### 阶段 A：纯逻辑迁移（低风险）

1. `isM3u8Url` + `MEDIA_PART_RE` 移到 `shared/url.js`；同步更新 `types/globals.d.ts` 与 background 引用
2. `parse.test.js` 改为直接 `require('../shared/m3u8.js')` **+ `require('../shared/url.js')`**（它还用 `resolveUrl`），不再创建 harness
3. 3 条源码断言搬进 `assets.test.js` / 新建 `architecture.test.js` —— **不是删除**，它们守的是 MV3 约束（SW 没有 `createObjectURL`）
4. 不碰队列与 DI

**验收**：`npm test` 全绿；`parse.test.js` 不再 require harness；`node -e "require('./shared/url.js').isM3u8Url(...)"` 正常

### 阶段 B：行为测试搬到消息边界（核心）

1. harness 加 `makePort()` + `waitFor(predicate, timeout)`
2. 11 处 `startActualDownload` 改写：

| 原用例 | 新驱动方式 |
|---|---|
| 直连完整下载 | `downloadM3U8` → 等 `taskFinished` + `queueUpdate` |
| master 取最高码率 | 同上，检查 `startStreamDownload.segments` |
| 分片失败 | `taskFinished.outcome === 'failed'` + `lastError` |
| 代理路径批处理 | 同上，检查 `begin/append/finish` |
| 取消后推进下一个 | 两次入队 → 等 `startStreamDownload` 发出 → `cancelDownload` → 等终态 |
| 成功/失败写历史 | 消息 + `waitFor(localData.history)` |
| 文件名清洗 | 消息传 `videoName`，断言 `downloads.download` 参数 |

3. `getQueue` → `checkDownloadStatus`；`getDetected` → `getAllDetectedUrls`（**过滤 `entries.length > 0`**，否则会把只有 `recentMedia` 的 tab 也算进来）
4. 孤儿任务用例保留"预置 storage + ready"（它是启动恢复，不是消息）
5. 保留 `__bg` 过渡，不删 harness

**验收**：`rg "startActualDownload|getQueue|setQueue|getDetected" test/flow.test.js` 为空；flow 连跑 20 次无 flake

### 阶段 C：启动门控 + 最小工厂（不追求 17→0）

1. `createBackground(deps)` **同步**返回 `{ ready, dispose }`
   - 依赖：`{ chrome, fetch, now, timers, shared }`
   - 监听器仍在顶层同步注册；`ready` 只是消息处理的门
2. 工厂是 **4 个**不是 3 个：`createDetection` / `createDownloader` / `createHistory` / `createOffscreen`
   - `progressPort` 归 downloader（`attachPort(port)`）
   - `crypto.subtle` 只属于 offscreen，不进 background
3. 抽取顺序：先 `history` + `downloader` 的状态进闭包，再 `detection`；**不要先做"外壳"**（外壳阶段状态仍在模块层，没有收益）
4. 每用例一个实例；`dispose` 清 `flushTimer` 与已注册的 listener
5. 新增用例：启动竞态回归、`saving` 阶段取消被拒、`streamDownloadProgress` 更新

**验收**：两个实例互不影响；早期消息不丢；无遗留 30 分钟定时器

### 阶段 D（可选）：core 拆分与 vm 退场

- 新建 `background/core.js`，`background.js` 变 thin bootstrap，manifest 不动
- 测试 `require('../background/core.js')`；`tsconfig.json` 的 include 补上；`assets.test.js` 的 importScripts 解析同步
- 删 `__bg` / `exportHook`

**验收**：`node -e "require('./background/core.js')"` 在没有 `global.chrome` 时成功；classic vm 加载 `background.js` 不报 `module is not defined`

---

## 5. 逐条裁决表

| 原方案条目 | 裁决 | 说明 |
|---|---|---|
| `isM3u8Url` → `shared/url.js` | ✅ 可做 | 纯函数；记得同步 `globals.d.ts` |
| `startActualDownload` → 消息 + settle | ⚠️ 改消息 + 事件等待 | settle 不是屏障 |
| `getQueue` → `checkDownloadStatus` | ✅ 可做 | 终态仍建议等 `queueUpdate` |
| `getDetected` → `getAllDetectedUrls` | ✅ 需过滤 | 只数 `entries.length > 0` 的 tab |
| `cancelDownload` → 消息 | ✅ 可做 | active 取消前先等 `startStreamDownload` 发出 |
| `setQueue` → 预置 `sessionData.queue` | ❌ 不可行 | 改两次消息入队 |
| `parse.test.js` 直接 require | ⚠️ 还要 require `url.js` | `m3u8.js` 不导出 `resolveUrl` |
| 删 3 条源码断言 | ❌ 不建议 | 搬进结构守卫；Node 的 URL 不会替你报错 |
| 直接给 `background.js` 加 `module.exports` | ❌ 不可行 | 拆 `background/core.js` |
| 3 个工厂 | ⚠️ 是 4 个 | 加 `createOffscreen` |
| 「先外壳后收状态」 | ❌ 无收益 | 先抽 history/downloader 的状态 |
| fake chrome 约 50 行 | ⚠️ 低估 | 80–150 行，建议拆 fake chrome / fake offscreen / port |
| 「17 单例导致测试互相污染」 | ❌ 动机不成立 | `createHarness` 每次都是新 vm 实例；真正 flake 源是 settle 与盲目 ready |

---

## 6. 验收清单

### 自动化（每阶段）

1. `npm test` 全绿（当前 83；`pretest` 会先跑 `tsc --noEmit`）
2. 阶段 B：无内部符号残留；flow 连跑 20 次无 flake
3. 阶段 C：两实例独立；早期消息不丢；`dispose` 后无遗留 listener/timer
4. 阶段 D：core 可在无 `chrome` 的环境 `require`；classic 加载不报错

### 手动冒烟（阶段 C 后必做）

- 直连 / master / 防盗链代理 / AES-128 各下载一次
- 取消 → 队列推进；下载中重载扩展 → 显示「已中断」
- X 推文页 SPA 内跳转 → 标题跟着路由变化（验证 Bug B 真修好了）
- `chrome://extensions` 的 SW 检查视图无红字

---

## 7. 如果只能做 3 件事

1. **阶段 B**：消息边界 + 事件契约 —— 测试质量收益最大
2. **阶段 C 的最小部分**：`ready` 门控 + 每用例实例 —— 先修掉 Bug A 那个真实竞态
3. **阶段 A 的守卫 + fake chrome 抽取**：保留结构守卫，抽 `createFakeChrome`，但先不删 vm/harness

---

## 8. 明确不做 / 延后

- vm 全量退场（`dom.test.js`、`offscreen.test.js`、`assets.test.js` 仍在用 vm，不要承诺"零 vm"）
- 17 个模块级单例"全部归零"
- "fake chrome ≤ 50 行"这类硬指标
- 删除源码文本断言（它们是 MV3 约束的守卫）
- 引入打包器 / 把 `background` 改成 `type: module`

# Changelog

## [2026-02-09] — 重构：精简代码、统一日志、清理废弃模块

### 核心变更
- **background.js** (1450 → 210 行)：删除离线缓存系统、传统 blob 下载路径、`downloadWithResume`/`handleDownloadErrorFallback` 等废弃代码；统一消息处理为 switch；修复 `progressPort` 重复声明；使用 `chrome.storage.session` 持久化 detectedUrls 解决 SW 休眠后数据丢失
- **popup.js** (727 → 280 行)：删除 `filterCheckbox`/`testStreamBtn` 等死代码；修复 `videoUrlsOrgin` 未定义变量；拆分 `validateM3u8UrlAndGetDuration` 为 `validateM3u8` + `parseDuration`
- **offscreen.js** (375 → 180 行)：删除 `handleTestConnection` 重复定义、`reportProgress` 死函数、过时注释
- **content.js** (95 → 39 行)：删除 `MutationObserver`/`autoDetectWithRetry`，改为纯被动响应
- **manifest.json**：移除 `debugger` 权限、`debug.js` content_script 注入、过时的 `web_accessible_resources`
- **debug.js**：删除（240 行，首行即 `return;` 已废弃）
- **文档**：9 个 MD 文件合并为 2 个（README.md + CHANGELOG.md），总计从 863 行精简至 ~200 行

### 统一日志系统
在所有 JS 文件顶部添加 `DEBUG` 标志，生产环境设为 `false` 一键关闭所有日志输出

### 代码量对比（最终实测）

| 文件 | 重构前 | 重构后 | 精简率 |
|------|--------|--------|--------|
| background.js | 1450 | 333 | -77% |
| popup.js | 727 | 264 | -64% |
| offscreen.js | 375 | 131 | -65% |
| content.js | 95 | 31 | -67% |
| debug.js | 240 | 删除 | -100% |
| 文档合计 | 863 (9个) | 67 (2个) | -92% |
| **总计** | **~3750** | **~826** | **-78%** |

---

## [2026-02-09] — 修复

- 使用 `chrome.storage.session` 持久化 detectedUrls，解决 SW 休眠后打开 popup 有时无数据的问题；getDetectedUrls 无内存时从 session 恢复 (background.js)
- 移除 background.js 中的 ES module import，改为本文件内声明常量，避免「Cannot use import statement outside a module」报错 (background.js)

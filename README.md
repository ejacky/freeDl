# FreeDl — Chrome 扩展

FreeDl 是一款 Chrome Manifest V3 扩展，用于检测并下载网页中的 m3u8 / HLS 格式视频，无需外部服务器或后端服务。

## 功能特性

- 🔍 **自动检测** — 通过 webRequest 自动捕获页面中的 m3u8 链接
- 🧩 **自动归并** — 同一视频的多码率清单与独立音轨合并成一条，一行就是一个视频
- 🌐 **跨站保留** — 切到别的站（或关掉标签页）之后，之前捕获的视频仍在，按来源分组、可直接下载
- 🎯 **只看当前** — 默认只显示正在播放的那个视频（按分片请求的活动时间判断），其余可展开
- 🏷️ **视频名称** — 列表显示页面标题而不是 m3u8 地址，悬停可查看完整链接；下载文件名与显示一致
- 📌 **状态区分** — 可下载 / 已下载 / 下载中 / 排队中 / 失败 / 已中断 / 暂不支持，状态由后台显式上报；
  「已下载」持久化，关掉 popup 再打开仍然记得
- 🖼️ **缩略图** — 从页面 `<video>` 当前帧本地绘制（不上传），拿不到时显示占位
- 🔐 **AES-128 解密** — 加密的 HLS（`#EXT-X-KEY:METHOD=AES-128`）自动取密钥、按分片解密后再拼接
- 🎬 **主播放列表** — 遇到 master playlist 自动选取最高码率的子流
- 🛡️ **防盗链回退** — 扩展直连被拒时，改由 content script 在页面上下文代取（带 Referer；先带 cookie，被 CORS 拒绝时自动降级为不带，成功模式按源记忆）
- 📥 **流式下载** — offscreen document 分段下载并合并，SW 不持有大块二进制
- ⏸️ **暂停 / 继续** — 下载中可暂停（当前批次跑完即停），继续时从断点接着下，不重下已完成分片；关掉 popup 再打开仍可继续
- 📊 **实时进度** — 弹窗内显示下载进度、百分比和状态，支持排队与取消
- 🔗 **多链接支持** — 检测到多条视频链接时可选

## 安装方法

### 开发者模式安装

1. 打开 Chrome 浏览器，访问 `chrome://extensions/`
2. 开启右上角的「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择本项目所在文件夹

> 需要 Chrome 116 及以上（依赖 `chrome.runtime.getContexts`）。

## 使用方法

1. 访问包含 m3u8 视频的网页
2. 点击 Chrome 工具栏中的 FreeDl 图标
3. 弹窗自动检测并显示页面中的视频链接
4. 点击「开始下载」按钮
5. 等待下载完成，文件将自动保存到浏览器下载目录

### 下载操作规则

| 行状态 | 下载/取消按钮 | 暂停按钮 | 说明 |
|---|---|---|---|
| 可下载 / 已取消 | ⬇ 下载 | 隐藏 | 取消后本会话显示「已取消」 |
| 准备中（取播放列表） | ⏹ 取消 | 禁用 | 避免「点了暂停却没反应」 |
| 下载中 | ⏹ 取消 | ⏸ 暂停 | 暂停在批次边界生效 |
| 已暂停 | ⏹ 取消（**点两次确认**） | ▶ 继续 | 占住唯一下载位；最多暂停 20 分钟 |
| 排队中 | ⏹ 取消 | 隐藏 | 有暂停任务占位时，开始新下载会提示 |
| 已中断 / 失败 | ⬇ 重试 + 行内「重新下载」 | 隐藏 | 后台被回收后不会再显示成暂停 |
| 已下载 | ⬇ 重新下载 | 隐藏 | |

## 文件结构

```
freeDI/
├── manifest.json      # 扩展配置文件（Manifest V3）
├── background.js      # Service Worker 入口：importScripts + webRequest + 启动副作用
├── content.js         # 内容脚本：在页面上下文代取播放列表与分片
├── popup.html         # 扩展弹窗界面
├── popup.js           # 弹窗：DOM 编排、检测与下载动作
├── popup.css          # 弹窗样式
├── offscreen.html     # Offscreen 文档入口
├── offscreen.js       # 分片下载、AES-128 解密与 Blob 组装
├── shared/            # 纯逻辑，浏览器与 Node 共用（命名空间 IIFE + 双导出）
│   ├── protocol.js    #   消息 action 常量（按方向分组）
│   ├── base64.js      #   编解码
│   ├── url.js         #   URL 解析、来源归一化、分辨率提取
│   ├── m3u8.js        #   m3u8 解析：分片/密钥/IV、master 变体、时长、音轨
│   └── media-key.js   #   同一视频的识别键（SW 与 popup 共用）
├── test/              # 零依赖测试（node --test）
├── package.json       # 仅用于跑测试，无运行时依赖
├── icons/             # 扩展图标
├── README.md          # 本文件
└── CHANGELOG.md       # 开发日志
```

**加载顺序**（改文件时务必同步）：`background.js` 顶部的 `importScripts(...)`、`popup.html` 与 `offscreen.html` 的 `<script>`、以及 `manifest.json` 的 `content_scripts[].js`。顺序漂移会被 `test/assets.test.js` 拦下。

## 技术架构

| 组件 | 角色 |
|------|------|
| **background.js** | Service Worker：`webRequest` 抓 m3u8 URL 并持久化；维护下载队列、任务状态（下载/排队/暂停/取消）；解析播放列表并调度下载 |
| **content.js** | 注入页面的内容脚本：接收 SW 请求，在页面上下文里 `fetch` 播放列表与分片（同源带 cookie；跨域先带 cookie，被 CORS 拒绝时降级为不带并记住可用模式；分片以 base64 回传） |
| **offscreen.js** | Offscreen Document：分段下载、重试、暂停/继续、keepalive、严格失败判定与 Blob 组装。**唯一创建 Blob URL 的地方**（MV3 SW 不提供 `URL.createObjectURL`） |
| **popup.js** | 弹窗 UI：展示视频列表、校验可读性、连接进度端口、启动/取消任务 |

### 下载流程

```
webRequest 捕获 URL → popup 列出 → 点下载
  → SW 取播放列表（直连 credentials:include → 失败则 content script 代理）
  → 若是 master playlist，取最高码率子流后重新解析
  → 分片：直连成功 → offscreen 直接下载；走代理 → content script 取 base64 → offscreen 组装
  → 随时可暂停/继续（批次边界生效；暂停期间 offscreen 定期 keepalive，SW 不被回收）
  → 落盘（chrome.downloads）→ 确认完成后释放 Blob URL
```

## 权限说明

- `activeTab` — 访问当前标签页信息
- `storage` — 使用 `session` 存储跨 SW 苏醒周期的 URL 与下载队列
- `webRequest` — 监听 m3u8 网络请求
- `downloads` — 触发浏览器文件下载
- `offscreen` — 创建 offscreen document 处理大文件下载与 Blob 组装
- `host_permissions` — 访问所有网站以获取视频片段

## 开发指南

### 修改代码后

在 `chrome://extensions/` 页面点击扩展的「刷新」按钮重新加载。

### 运行测试

```bash
node --test test/            # 或 npm test
```

`npm test` 会先跑 `tsc --noEmit`（类型检查），再跑单元测试 —— 未声明的变量、`unknown` 属性访问这类问题在提交前就会被拦下。

首次需要装开发依赖（只用于检查与测试，不进扩展包）：

```
npm ci        # 或 npm install
```

测试在 Node 里用 `chrome` stub 加载 `background.js`，覆盖解析、主播放列表、分片失败、取消推进队列、代理路径与重复入队。

### 调试日志

每个 JS 文件顶部有 `DEBUG` 开关，默认 `false`（生产环境保持关闭）。
调试时改成 `true`，日志统一带 `[FreeDl]` 前缀。

## 已知限制

- 缩略图只能从页面里的 `<video>` 抓当前帧：iframe 内嵌播放器、closed shadow DOM、DRM（黑帧）拿不到；
  跨域且无 CORS 的 `<video>` 会污染 canvas，退回 `poster` 或占位
- 缩略图只在打开 popup 时实时抓取（毫秒级），不做持久化；页面切走/关闭的条目显示占位

- 捕获结果按标签页保留：导航、跨站跳转、甚至关闭标签页后都不清空，随浏览器退出自然清空；
  每标签页最多 50 条、全局最多 500 条，超出按最久未活动淘汰
- 跨站后若原页面已离开，被防盗链保护的源无法再走页面代理，会提示「来源页面已离开」，需回到原页面重试
- 「已下载」按视频 URL 记录，不校验文件是否还在磁盘；⬇ 始终可以重新下载
- 支持 HLS AES-128 加密（自动取密钥并按分片解密）；`SAMPLE-AES` / DRM（Widevine、FairPlay）与
  `#EXT-X-BYTERANGE` 单片多段清单仍不支持，会在列表里标为「暂不支持」并禁用下载
- 音视频分离的源（例如 X）：下载的是视频流，**没有声音**，列表里会标注「音轨分离」（本扩展不做混流）
- 同一视频只保留一条（分辨率最高 / master 优先）；不提供按码率展开选择
- 不支持 `SAMPLE-AES` / DRM 加密流与 `#EXT-X-BYTERANGE` 单片多段清单，遇到会明确报错而不是产出坏文件
- 输出是 TS 分片直接拼接后命名为 `.mp4`，不含转封装
- 列表默认只显示「正在看的」那个视频：按同一视频 ID 的分片请求活动时间判断，其余用底部「显示全部」展开。
  页面预加载但没播放过的视频不会顶替当前视频；若从未播放过任何视频，则退回显示全部
- 直播流（无 `#EXT-X-ENDLIST`）只能取到当前窗口
- 暂停的已下载分片保存在内存里：暂停超过 20 分钟会自动中断；同一浏览器会话内后台进程被回收会记为「已中断」；
  浏览器重启后暂停任务随 `storage.session` 清空而消失（与排队任务一致）。暂停中的任务占住唯一传输位，新下载排队。
- 后台进程被回收/刷新后，暂停任务会显示「已中断」并在行内提供「重新下载」，不会停留在点了继续却提示任务不存在的状态。
- 直连路径的暂停依赖挂起的 offscreen 请求，暂停超过约 5 分钟可能碰到 Chrome 的单请求上限而被回收；
  页面代理路径按批通信，不受这个限制

## 更新日志

详见 [CHANGELOG.md](./CHANGELOG.md)

## 许可证

MIT License

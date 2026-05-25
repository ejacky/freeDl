# FreeDl — Chrome 扩展

FreeDl 是一款 Chrome Manifest V3 扩展，用于检测并下载网页中的 m3u8 / HLS 格式视频，无需外部服务器或后端服务。

## 功能特性

- 🔍 **自动检测** — 通过 webRequest 自动捕获页面中的 m3u8 链接
- 📥 **流式下载** — 使用 offscreen document 分段下载并合并为 MP4 文件
- 📊 **实时进度** — 弹窗内显示下载进度、百分比和状态
- 🔗 **多链接支持** — 检测到多条视频链接时可选

## 安装方法

### 开发者模式安装

1. 打开 Chrome 浏览器，访问 `chrome://extensions/`
2. 开启右上角的「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择本项目所在文件夹

## 使用方法

1. 访问包含 m3u8 视频的网页
2. 点击 Chrome 工具栏中的 FreeDl 图标
3. 弹窗自动检测并显示页面中的视频链接
4. 点击「开始下载」按钮
5. 等待下载完成，文件将自动保存到浏览器下载目录

## 文件结构

```
freeDI/
├── manifest.json      # 扩展配置文件（Manifest V3）
├── background.js      # 后台 Service Worker：URL 检测 + 下载调度
├── content.js         # 内容脚本：被动响应弹窗查询
├── popup.html         # 扩展弹窗界面
├── popup.js           # 弹窗逻辑：检测、选择、启动下载
├── popup.css          # 弹窗样式
├── offscreen.html     # Offscreen 文档入口
├── offscreen.js       # 流式分段下载与合并
├── icons/             # 扩展图标
├── README.md          # 本文件
└── CHANGELOG.md       # 开发日志
```

## 技术架构

| 组件 | 角色 |
|------|------|
| **background.js** | Service Worker，通过 `webRequest` 监听 m3u8 URL 并存储；接收下载命令后调度 offscreen 下载 |
| **content.js** | 注入页面的轻量脚本，被弹窗调用以获取 background 中缓存的 URL 列表 |
| **popup.js** | 弹窗 UI 逻辑：展示视频列表、连接下载进度端口、启动/监控下载 |
| **offscreen.js** | 在 Offscreen Document 中运行，分段下载 TS 文件并合并为 MP4 Blob |

## 权限说明

- `activeTab` — 访问当前标签页信息
- `storage` — 使用 `session` 存储跨 Service Worker 苏醒周期的 URL 数据
- `scripting` — 注入 content script 到标签页
- `webRequest` — 监听 m3u8 网络请求
- `downloads` — 触发浏览器文件下载
- `offscreen` — 创建 offscreen document 处理大文件下载
- `host_permissions` — 访问所有网站以获取视频片段

## 开发指南

### 修改代码后
在 `chrome://extensions/` 页面点击扩展的「刷新」按钮重新加载。

### 调试日志
在每个 JS 文件顶部设置 `DEBUG = true` 可开启详细日志（生产环境保持 `false`）。

## 更新日志

详见 [CHANGELOG.md](./CHANGELOG.md)

## 许可证

MIT License

# Changelog

## [2026-12-12] — 修复暂停任务的「幽灵态」+ 明确开始/暂停/取消规则（v1.4.0）

### 现象
暂停后刷新视频页面（或后台进程被回收），popup 仍显示「已暂停」；点继续提示
「任务已中断或不存在」，且行内**没有重新下载入口**。

### 根因
- 端口重连时 `checkDownloadStatus` 只应用非空队列；SW 恢复后把清空的队列忽略了，
  popup 一直抱着 paused 的旧快照，`resolveStatus` 把历史里的 interrupted 盖住。
- `checkDownloadStatus` 不等 `queueReady`；`restoreQueue` 写中断历史是异步链；
  队列快照还可能早于 `allItems` 建好就被丢掉。

### 修复
- popup 新增 `refreshQueueState`：**空/非空队列都应用**；端口重连、暂停/继续/取消
  失败后都重新同步；`detectVideo` 渲染完成后补应用最新快照。
- `checkDownloadStatus` 等 `queueReady`；`restoreQueue` 等中断历史落盘后再清队列。
- 失败/中断行增加行内「重新下载」入口；错误文案改为「该下载已不在队列（后台可能被回收），可重新下载」。
- 产品规则：准备阶段暂停按钮禁用（状态显示「准备中…」）；暂停中取消需二次确认；
  取消后本会话显示「已取消」；有暂停任务占位时开始新下载会提示；暂停行 tooltip 标注 20 分钟上限。

### 测试
新增 7 个用例（dom 重连/空队列/重试入口/准备阶段/取消确认/占位提示、flow 的
`checkDownloadStatus` 门控与 `phase` 快照），合计 **112** 个用例，`npm test`（含 `tsc --noEmit`）全绿。

---

## [2026-12-12] — 下载暂停 / 继续

### 背景
下载只能等完或取消，想在带宽/时间之间让路时没有中间选项。

### 实现
- 每行新增「⏸ 暂停 / ▶ 继续」按钮；active 时暂停、paused 时继续；⏹ 取消对 paused 同样可用。
- 任务状态新增 `paused`：暂停不写历史、不推进队列；继续成功后照常写 `downloaded`，超时/回收写 `interrupted`。
- 暂停在**批次边界**生效（直连 5 片/批、代理 3 片/批），不 abort 在飞请求，避免丢半批数据。
- 直连：offscreen 的下载循环在每批前等待 resume；resume 只解除暂停，完成仍由原先的 start 流程收尾。
- 代理：SW 的批循环等待暂停 promise；resume 唤醒，取消/中断唤醒后按对应状态收尾。
- 保活：offscreen 持有任务期间每 20s 发一次 keepalive（Chrome 109+ 起会重置 SW 空闲计时）；暂停超过 20 分钟自动中断。
- SW 被回收后，`restoreQueue` 把 paused 也当孤儿记 interrupted（文案区分「暂停期间后台被回收」）；
  浏览器重启则随 `storage.session` 清空（与排队任务一致）。
- popup 进度区显示「已暂停 · N%」；暂停/继续失败时用 `showStatus` 展示后台原因。

### 测试
新增 offscreen 暂停/取消/keepalive 4 条、flow 直连/代理/取消/超时/恢复 5 条、popup 状态 1 条、dom 按钮 1 条；
合计 **105** 个用例，`npm test`（含 `tsc --noEmit`）全绿。

### 已知限制
- 暂停的已下载分片在内存里；浏览器重启后任务消失，直连路径暂停超过约 5 分钟可能被 Chrome 单请求上限回收
  （页面代理路径按批通信，不受影响）。
- 暂停中的任务占住唯一传输位；页面代理下载仍需来源页面保持打开。

---

## [2026-12-12] — 修复：CDN 只回 Allow-Origin 时页面代理取流失败（Failed to fetch）

### 现象
下载报「获取播放列表失败（直连 HTTP 403；代理 Failed to fetch）」：页面自身能正常播放，
但扩展的直连与页面代理两条通道都失败。

### 根因
两条通道各自失败，缺一不可：

- **直连**：后台 SW 发起的请求没有页面 Referer，被 CDN 的 Cloudflare 防盗链规则拒绝 → 403。
  这是设计里本来就该触发「改走页面代理」的信号。
- **代理**：`content.js` 对所有请求写死 `credentials: 'include'`。该 CDN 只回
  `Access-Control-Allow-Origin: <页面源>`，**不回** `Access-Control-Allow-Credentials`；
  带凭据的跨域请求会被浏览器按 CORS 拒绝，fetch 抛 `TypeError: Failed to fetch`。
  页面自己的播放器（hls.js 默认不带凭据）因此能正常播放，只有我们的代理失败。

### 修复
- `content.js` 改为「凭据模式降级」：同源只带 cookie；跨域先带 cookie，失败（CORS/网络错误、
  HTTP 非 2xx、返回内容不是 m3u8、空分片）再换成浏览器默认的不带 cookie 重试；
  成功后按源记住可用模式，长视频的几百个分片不会重复试错；超时不重试，避免等待翻倍。
- 两种模式都失败时，错误里带两种模式各自的原因（如
  `请求失败：带 cookie=Failed to fetch；不带 cookie=HTTP 403`）。
- 需要 cookie 的源行为不变（第一次带 cookie 就成功）；同源请求不参与降级。

### 测试
新增 `test/content.test.js`（vm + 假 chrome/fetch，10 个用例：降级成功、cookie 源不重试、同源、
403 降级、200 非 m3u8 重试、双失败错误、超时不重试、分片 base64、空分片、成功模式缓存）与一条
flow 用例（两条通道都失败时 `lastError` 保留原文）。合计 **94** 个用例，`npm test`（含
`tsc --noEmit`）全绿。

### 不做
- 用 `declarativeNetRequest` 给扩展请求改写 Referer，让直连也过防盗链（要新增权限，单独评估）
- `all_frames` / 按 frameId 路由代理

---

## [2026-12-11] — 渲染层首次有自动化覆盖（阶段 3 第一步）

### 为什么
最近几轮的 bug（`key is not defined`、折叠行、下钻）**全部出在渲染层**，而它此前 0 覆盖：
`renderVideoList` / `showAllVideos` / `createItemDom` 都在 `DOMContentLoaded` 闭包里，`node --test` 够不到。

### 做法
- 引入 `happy-dom`（dev 依赖）
- `test/dom.test.js`：用 **真实的 popup.html** 建 DOM，按 html 里的脚本顺序执行 `shared/*` + `popup.js`，
  用假的 `chrome.*` 驱动一次完整的 `detectVideo → render`，然后对真实 DOM 断言
- 不引入 store/view 重构也能先覆盖：只要能启动 popup，就能断言渲染结果

### 覆盖
1. 主列表默认只显示当前视频；组标题带总数、可下钻、有 `›` 箭头
2. 点组标题进入下钻层看到全部条目，点「← 返回」回到主列表
3. 单视频的组不可下钻

### 现状
83 个用例（80 + 3），`npm test` 仍先跑 `tsc --noEmit`。

---

## [2026-12-11] — 类型护栏（阶段 1，不改运行时代码）

### 加了什么
- `tsconfig.json`：`allowJs` + `checkJs` + `noEmit` + `moduleDetection: force`，类型来自 `@types/chrome`
- `types/globals.d.ts`：声明 `importScripts` 与 5 个共享模块的全局（`FreeDlMsg/Keys/Base64/Url/Media/M3u8`），
  这样 tsc 才能区分"已知全局"和"漏声明的自由变量"
- `package.json`：`pretest` 先跑 `tsc --noEmit`，`npm test` 从此自带类型检查

### 修了什么（都是类型问题，无运行时改动）
- `chrome.storage.*` 返回 `unknown` → 在读取处显式收窄
- webRequest 监听器签名与阻塞重载不匹配 → 对 API 对象收窄
- `detail.documentUrl` 在 `@types/chrome` 里未声明 → 局部收窄
- `crypto.subtle.importKey` 重载不匹配 → 对 `subtle` 收窄
- `takeLastError` 的返回值显式标注

### 守卫已验证
故意在 `showAllVideos` 里插入 `const probe = key;`：
```
popup.js(566,23): error TS2552: Cannot find name 'key'. Did you mean 'KEYS'?
```
—— 正是之前那条「检测视频失败: key is not defined」的同类错误，现在在提交前就能拦住。

基线：**48 个类型错误 → 0**，80 个用例仍全绿。

---

## [2026-12-11] — 存储键收敛、删兼容代码、修「清除记录复活」 (v1.3.0)

### 存储
- 新增 `shared/keys.js`：background 与 popup 的存储键唯一来源，改名时不会漏
- 键名语义化：`detectedV2`→`videos`、`downloadQueue`→`queue`、`downloadHistory`→`history`、
  `videoThumbs`→`thumbs`
- 未发布、无用户数据，因此**不做任何迁移**：升级后旧键不会再被读取

### 删除兼容代码
- `LEGACY_URL_KEY` / `LEGACY_PAGE_KEY` / `DETECT_VERSION` 与旧格式迁移分支（`restoreUrls` 45 → 20 行）
- 连带删除「旧格式 session 数据能迁移」用例

### 修复：清除记录会被后台缓存「复活」
- popup 的「清除记录」只删 `storage.local`，而 background 还持有 `historyCache`（只加载一次的单例），
  下次 `recordHistory` 会把整份旧缓存写回
- 新增 `MSG.clearHistory`，由 SW 统一清缓存 + 存储；新增回归用例（下载 → 清除 → 再下载，历史只应有新记录）

### 测试
80 个用例（删 1 条迁移用例，加 1 条清除历史用例）

---

## [2026-12-11] — 命名准确性、按组下钻、历史状态区分（v1.2.0）

### 命名：标题要跟着「页面+路由」走
- SPA（X）里 documentId 不变但路由会变，之前整站共用第一次抓到的标题 → 现在标题缓存的键是
  `tabId|documentUrl`，首页与推文各自的视频各得其名；`docUrl` 一并持久化
- 同一文档里后来才捕获的视频（滚动加载、清单 token 轮换）复用已抓到的标题，不再退化成域名

### 列表：其它来源不再摊开
- **其它来源也遵守「只看当前视频」**：每组只显示最有代表性的一条（最近活动优先），
  修复「同一页面在别的 tab 里显示成 N 行、看起来像重复」
- 组标题显示该来源的**真实视频总数**，不再显示「（显示 N 条）」
- 「其它来源」链接去掉「· N 个视频」

### 下钻
- 组标题可点击（有折叠时出现 `›`）：进入该组详情层，看全部条目，`← 返回` 回到主列表
- 详情层按最近活动排序，下载/删除/缩略图复用现有逻辑；组被删空或切换视图时自动退出

### 下载文件名
- 落盘前统一 `safeFileName()`：页面标题里的 `: / ? * |` 等非法字符、Windows 保留设备名
  （`CON`/`NUL`/`COM1`…）、空名都会处理，修复 `chrome.downloads` 报 `Invalid filename`

### 状态：区分「本次失败」与「上次失败」
- 历史带出的失败显示 `上次失败 · 2 天前`，本会话失败的才是 `下载失败`

### 测试
80 个用例（新增：SPA 路由标题、同文档后捕获标题、文件名清洗、代表项选择、下钻判定、
相对时间与状态文案）。

---

## [2026-12-11] — 重构：shared 层、协议常量化、结构守卫（行为不变）

### 做了什么
- **新增 `shared/`**：`protocol.js`（15 个 action 常量）、`base64.js`、`url.js`、`m3u8.js`（解析 + 元信息，11 个导出）；`media-key.js` 从根目录移入
- **消除重复**：base64 两份 → 一份；URL 解析两套 → 一套；popup 里 6 个纯转发函数删除；所有 `action: '...'` 改为 `MSG.*`
- **删除死代码**：`URL_STORAGE_KEY`、`content.js` 的 `getVideoThumbs`（已被 `scripting.executeScript` 取代）、`clearOtherSources` 处理器、background 未使用的 `normalizeVideoUrl` 解构
- **新增 `test/assets.test.js`**：钉住 manifest / html / `importScripts` 的引用与顺序、`shared/*` 的纯净性、以及「浏览器全局导出的 key === require 的 key」

### 规模
```
background.js 1325 → 1165    popup.js 1561 → 1451
content.js     154 →   69    shared/ 新增 4 个模块（327 行）
```

### 为什么
基线是 3.4k 行、单文件 1300+ 行、14 个分节。拆分的边界按「是否有状态」划：`shared/` 全是纯逻辑（零 chrome/DOM 依赖，可 `require`），有状态的部分留在入口。

### 怎么保证没改行为
- 73 个用例全绿（原 68 + 守卫 5）
- 规则逐字搬移：`parseM3U8`、`parseKeyLine`、`RE` 判定一个字符没动
- 手动冒烟：加载已解压 → SW 控制台无红字 → 检测/下载/AES-128/缩略图

### 未完成
- popup 纯函数区（约 540 行）与 background 四拆未做；前置是先把可变状态收敛成模块自持

---

## [2026-12-11] — 支持 AES-128 加密的 HLS

### 现象
Yahoo 那类站点能识别到视频，但点下载报「该视频为加密流（EXT-X-KEY），暂不支持」。
这是此前为「不产出坏文件」加的硬拦截。

### 实现
- **解析**：`parseM3U8` 不再一看到 `EXT-X-KEY` 就抛错，改为按规范逐段记录密钥
  - `#EXT-X-KEY` 更新当前密钥、`METHOD=NONE` 清空、中途换 key 逐段生效
  - `IV=0x…` 优先；缺省时按**媒体序列号**（`#EXT-X-MEDIA-SEQUENCE` + 分片序号）推导 128 位大端
  - `#EXT-X-MAP` 的 init 段不加密，key 置空
  - `METHOD=SAMPLE-AES`、非 `identity` 的 `KEYFORMAT`（DRM）仍明确报错
- **取密钥**：新增 `fetchKeyBase64`，复用「直连（带 cookie）→ content script 页面代理」两条通道，
  同一 URI 每个任务只取一次，强制校验 16 字节
- **解密**：统一在 offscreen 里用 Web Crypto 做 AES-128-CBC（自带 PKCS#7 去填充），
  `CryptoKey` 按密钥内容缓存；init 段跳过；解密失败不重试，直接报错
- **代理路径**：分片描述符带上 `keyBase64`/`ivHex`，`appendProxyChunks` 解密后再入缓冲区；
  SW 现在会检查追加结果，解密失败不再被静默吞掉
- **UI**：加密流不再标记「暂不支持」，行内改标「加密」；BYTERANGE 仍不支持

### 测试
新增：密钥解析/轮换/`METHOD=NONE`/显式 IV/序列号推导/init 不加密/SAMPLE-AES 与 DRM 报错、
AES-128 与 Node `webcrypto` 的加解密互通、密钥长度校验、popup 的加密标记。
合计 66 个用例通过。

---

## [2026-12-11] — 缩略图大量占位 + 部分站点识别不到

### 缩略图为什么大多是灰的
`planThumbs` 的「当前视频」分支用**分辨率**做否决：`item.url` 是该视频码率最高的那条清单，
而 `<video>` 的 `videoWidth/Height` 取决于播放器**当前实际选的那一档**。X 这类自适应码率站点两者经常不一致，
于是正在播的那一行也被判不匹配、掉到第二层、第二层又要求严格相等 → 占位。

- 当前视频改为**只按时长**绑定（未暂停优先、面积最大），分辨率不再否决
- 其余行：分辨率信息**双方都有**时才做否决；信息不足时改为「唯一才匹配」——
  该条目只有一个候选、且该 thumb 只对应这一个条目才分配，否则仍占位

### Yahoo 这类页面为什么识别不到
实测该页视频确实是 HLS（`https://gw-yvpub.yahoo.co.jp/v1/hls/<id>/video.m3u8` + `flvcdn.net/.../output_N.ts`），
URL 本身能命中现有规则。问题出在**校验之后被静默丢掉**：签名 URL 需要 Referer / 有时效，
`validateM3u8` 拿到 404 或非 `#EXTM3U` 正文就判 `definitive` 并丢弃。

- `collectVideos`：URL **明确是播放列表**的条目，校验失败时降级为 `needsProxy`（显示「受限」）保留，
  用户仍可点下载，失败会给出真实错误；泛匹配命中的（`/stream/` 之类）仍按原规则丢弃
- `isM3u8Url` 增加参数形式与无扩展名形态：`[?&=_-]m3u8` 也能命中（如 `...play?format=m3u8`）
- 空态文案带上捕获条数：「捕获到 N 条链接，但没有可下载的视频」，便于区分「没捕获」与「捕获了但不可用」

### 测试
59 个用例（新增：当前视频不被分辨率否决、信息不足时唯一匹配、播放列表降级保留、`isM3u8Url` 新形态）。

### 捕获诊断
「识别不到」分两种：请求没被看到、或看到了但被丢弃。为了不再靠猜：

- 后台记录每个标签页最近 10 条**疑似媒体请求**（`m3u8|m3u|mpd|mp4|m4s|ts|manifest|playlist`）以及它们是否被识别，
  同时单独记录 `tabId <= 0` 的请求（worker 发起等无法归属标签页的情况）
- `getAllDetectedUrls` 会把「只有媒体请求、没有播放列表」的标签页也返回，并带上这些记录
- popup 空态据此给出不同文案：
  - `未检测到视频链接 · 打开视频并播放后重试` —— 什么都没看到
  - `未识别到播放列表 · 最近 N 个媒体请求，例如 <url>` —— 看到了但没识别（悬停看更多）
  - `捕获到 N 条链接，但没有可下载的视频` —— 识别到了但校验/归并后为空

---

## [2026-12-11] — 列表显示视频缩略图

### 实现
- `content.js` 新增 `getVideoThumbs`：遍历最多 4 个 `<video>`，把**当前帧**画到 160px 宽的离屏 canvas
  转成 JPEG dataURL（复用同一个 canvas、逐个 try/catch）；跨域污染 canvas 时退回 `video.poster`
  （只接受 `https:` / `data:image/`）；全程不 seek、不改播放状态；返回体带 `v: 1`
- 数值与展示解耦：`validateM3u8` 新增 `durationSec`，匹配一律用数值，不再解析 `0:14` 这种展示串
- `popup.js` 新增纯函数 `planThumbs`（**宁占位不错配**）：
  1. 当前视频优先绑定「未暂停 + 面积最大」且时长/分辨率对得上的 video；
  2. 其余行要求**时长差 ≤1.5s 且分辨率一致**，按差值唯一分配，出现并列就放弃
- 缩略图作为 item 状态在 `createItemDom` 里渲染（`showAllVideos` 每次重建 DOM，事后 patch 会丢图）；
  采集在渲染之后异步进行，`Promise.allSettled` + 1.5s 超时，**失败不重试**，旧版本 content script 不回 `v:1` 直接当没有
- CSS：缩略图 56×32 `flex-shrink:0`；`.item-meta` 加 `flex-wrap`（否则 420px 下会溢出到按钮上）；
  占位用 CSS 渐变块（不用 emoji，避免跨平台字形不一致）
- 无障碍：缩略图 `alt=""` + `aria-hidden` + 不可拖拽，不进 Tab 序
- 标题 tooltip 从 URL 改成视频名称（列宽被压缩后仍能看到全名）

### 不做
从 m3u8 解帧（需内置 HLS 解码）、`all_frames`、shadow DOM、og:image 兜底、`storage.session` 缓存、hover 预览。

### 测试
新增 `durationSec` 透传、`planThumbs`（4 视频不串号、并列放弃、当前视频守卫、无效 thumb 过滤）、
`isSafePosterUrl`。合计 55 个用例通过。

---

## [2026-12-11] — 修复「第二次打开 popup 为空」+ 跨站保留捕获结果

### 现象
第一次打开 popup 能看到视频，关掉再打开却显示「未检测到视频链接」。
根因：每次 `main_frame` 都无条件清空该标签页的捕获结果，而页面重载后播放列表若命中 HTTP 缓存
就不再产生 webRequest，清空后没有任何补回。（存储读改写竞态已实测排除，不会丢数据。）

### 修复
- **导航不再清空**：`main_frame` 只更新来源、重置「谁在播」的活动表，捕获结果保留；
  关闭标签页也保留，标记为「已关闭」
- **来源按每个 URL 记录**：`detectedUrls` 改为 `Map<url, {origin, title, lastSeen}>`，
  跨站后各来源分组标题正确；来源取**顶层页面 origin**（`main_frame` + 启动时用 `chrome.tabs.query` 播种），
  不再用 `details.initiator`（iframe/播放器域的问题）
- **标题快照**：该 (标签页, 来源) 首次出现时抓一次页面标题，跨站/关标签页后名称不会退化成当前页标题
- **跨站下载不再用错上下文**：新增 `proxyTabIdFor`，只有来源与标签页当前页面一致时才允许走页面代理，
  否则退回直连并提示「来源页面已离开」（此前会用当前页面的 Referer 去取受限流，必然失败）
- **按视频删除**：删除一行会跨标签页删掉同一视频的所有码率/音轨副本，避免下次打开「复活」
- **视图**：默认显示当前来源 + 正在播放的那条，其它来源折叠成「其它来源 N 个 · M 个视频」；
  可切换「看全部视频」，分组标题吸顶、单层滚动
- **存储**：写全量快照（去掉读改写）+ 250ms 尾防抖；每标签页 50 条 / 全局 500 条，
  按 `lastSeen` LRU、整组淘汰、活跃组不淘汰；旧格式 session 数据自动迁移
- **错误不再吞**：`getAllDetectedUrls` 失败返回 `{success:false,error}`，
  空态区分「没捕获到」「捕获到但都不可用」「检测失败」

### 测试
新增导航保留、跨站来源、关闭标签页保留、旧数据迁移、来源分组、主视图选择、代理上下文等用例。
合计 47 个用例通过。

### 已知未做
- 来源分组超过 12 个时只校验最近的 12 个（懒校验/校验缓存留待后续）
- 没有「清空其它来源」的一键入口
- 未给「正在播放」加视觉徽标（只用于选当前视频）

---

## [2026-12-11] — 区分「已下载 / 下载中 / 可下载 / 失败」等状态

### 现象
列表只有「下载中 / 排队中」有提示，其余状态不可见；`completed`/`error` 只存在于本次 popup 会话，
关掉再打开全部回到空白；无法区分「下过」和「没下过」。

### 修复
- **显式终态**：后台在任务收尾统一发 `taskFinished{outcome ∈ downloaded|failed|cancelled|interrupted}`，
  popup 不再用「进度 100% / 从队列消失」推断。此前分片下完就发 100%，保存失败会「先绿后红」
- **保存阶段**：进入 `downloads.download` 前标记 `saving`，此阶段取消被拒绝，
  不再出现「取消了但文件其实已保存、历史却记成功」的错位
- **中断与失败分开**：SW 被回收导致的孤儿任务记为 `interrupted`（可重试），不再永久标成「下载失败」
- **重复入队**：返回 `alreadyQueued`，不再报「下载失败: 已在下载队列中」；去重改用视频 ID 归一化，
  同一视频换 token 仍视为同一个
- **历史持久化**：`storage.local` 记录 `{name, filename, at, ok, outcome, live, error, v}`，
  键用「有 ID → 视频 ID 路径；无 ID 且带 query → 不匹配」，串行写入、200 条 / 90 天裁剪；
  关 popup、重启浏览器后仍显示「已下载」；footer 提供「清除记录」
- **暂不支持**：检测期识别加密流与 BYTERANGE，标为「暂不支持」并禁用下载，不再让用户反复重试必然失败的下载
- **在途可见**：页面切走后正在下载/排队的条目仍以合成行显示，可以继续取消
- 状态渲染统一由 `resolveStatus` 决定（优先级 unsupported > saving > active > queued > cancelling >
  interrupted > failed > downloaded > available）；修复切换「显示全部/只看当前」后状态文字丢失的问题
- 失败/中断在行内显示一行原因（tooltip 全文），按钮变为「重试」

### 测试
新增 `resolveStatus` 优先级、`statusLabel` 全状态、`nextBaseStatus`、`historyKeyFor`、`baseStatusFromHistory`、
`alreadyQueued`、成功/失败/中断三类历史写入。合计 41 个用例通过。

---

## [2026-12-11] — 列表显示视频名称而不是 m3u8 地址

### 现象
列表每行显示的是截断后的 m3u8 URL（`https://video.twimg.com/amplify_video/21…`），看不出是哪个视频，
和最终保存的文件名也对不上。

### 修复
- 每行主文本改为视频名称：取该条目标签页的标题（与下载文件名同一套逻辑），拿不到标题时用域名兜底
- 同一页面有多个视频时名字相同，自动加 `（2）`、`（3）` 序号区分；序号只用于显示，不进文件名
- 完整 URL 移到 `title` 属性，鼠标悬停仍可查看
- `startDownload` 直接复用行内名称作为文件名，保证「显示什么、存成什么」
- 标题来自页面、属于不可信文本：拼进 `innerHTML` 前统一转义（新增 `escapeHtml`）
- 样式：新增 `.item-title`（两行截断、按词换行），移除只为 URL 服务的 `.url-text`

### 测试
`test/popup.test.js` 增加 `composeDisplayNames`（同名编号、空名兜底）与 `escapeHtml` 用例。合计 31 个用例通过。

---

## [2026-12-11] — 修复：列表里堆着页面预加载的其它视频

### 现象
上一条修复之后，同一个视频已经只占一行；但 popup 仍显示 5 行 —— 那 5 行其实是 5 个**不同的**视频
（时长 0:14 / 0:45 / 0:15 各不相同，宿主还有 `prod-fastly-p.video.pscp.tv`）。
原因是扩展把整个标签页历史上抓到的视频都列了出来，包括时间线里预加载、用户从没播过的那些。

### 修复
- 新增 `media-key.js`（SW 用 `importScripts`、popup 用 `<script>` 共用）：
  `idToken()` 从 URL 路径里取出视频 ID，播放列表与它的分片路径不同但 ID 相同，可据此关联
- 后台在 `onBeforeRequest` 里对**每个**请求记录「该视频 ID 最后一次活动时间」：
  播放列表只在开始时请求一次，分片则一直在请求，所以活动时间能区分「正在看的」与「预加载过的」
- `getAllDetectedUrls` 带上每个标签页的活动表；popup 据此选出当前视频
- **默认只显示当前视频**，底部提供「显示全部 N 个 / 只看当前视频」切换；
  计数显示为「当前 1 / 共 5 条」，避免让人以为链接被吞了
- 没有任何活动记录时（页面刚打开、视频没播）退回显示全部，不会误藏
- 导航清理时一并清掉该标签页的活动表

### 测试
`test/popup.test.js` 增加 `idToken` 跨路径关联与 `pickCurrentVideoUrl` 用例；
`test/flow.test.js` 增加「分片活动按视频 ID 记录」用例。合计 28 个用例通过。

---

## [2026-12-11] — 修复：一个视频在弹窗里显示成多条

### 现象
X（`video.twimg.com`）的一条推文视频在 popup 里显示成 4 行：同一视频的不同码率清单 + 两条音轨清单各自成行。
实测该页面捕获到 13 条链接、其实只有 4 个视频。

### 根因
- popup 只按完整 URL 去重，没有「同一个视频」的概念；播放器对同一视频的每个 rendition 都会发一次请求
- 独立音轨（`mp4a/*.m3u8`）本身是合法 media playlist，被当成一个视频
- master 与变体的合并方向反了：命中变体时删的是 **master**、变体全部保留；且用 basename 匹配，
  `/1080/index.m3u8` 与 `/720/index.m3u8` 的 basename 都是 `index.m3u8`，于是每个变体都「命中」
- 只有 `tabs.onRemoved`，整页导航后上一页的链接不会被清理

### 修复
- 新增分组键：按路径里「像视频 ID 的段」归组（长度 ≥ 8、url-safe、数字 ≥ 4，排除 `1280x720` 这类分辨率段，
  且不把文件名当 ID —— `.m3u8` 里的数字会让文件名被误判）
- 组内优先选视频流、再按分辨率从高到低；每组最多验证 3 个候选、并发 6，把几十次请求降到每组一次
- 音轨清单在同组内被丢弃；master 的变体与音轨（`#EXT-X-STREAM-INF` / `#EXT-X-MEDIA`）跨组也会被剔除
- 同一路径不同 `?token=` 只留一条；404/410 直接判定为非播放列表
- 列表按最近检测排序；行内显示分辨率；音轨被合并的视频标注「音轨分离」
- 后台在 `main_frame` 请求时清空该标签页的检测结果（SPA 的 `pushState` 不受影响）
- 修 `persistUrls` 的早退缺陷：清理后 `storage.session` 里不会再有残留、SW 重启也不会复活

### 测试
新增 `test/popup.test.js`（10 个用例，直接使用截图里的真实 URL 作为 fixture）；`test/flow.test.js` 增加导航清洗用例。
合计 25 个用例通过。

---

## [2026-12-11] — 修复：主播放列表、代理下载路径与下载状态机

审计未提交的「防盗链代理」改动后发现三处必挂点，连同状态机回归一起修复。

### 必修缺陷

- **主播放列表必失败**：判定原先依赖「解析结果是否都是 `.m3u8`」，而 `parseM3U8` 对标准 master playlist 返回空数组，
  `segments.length > 0` 先短路，导致下载 master 必然报「未找到有效的视频片段」。
  改为按内容判定（`#EXT-X-STREAM-INF`），并抽出 `fetchPlaylistText` 让直连与代理共用。
- **代理路径必然失败**：`downloadViaContentScript` 在 Service Worker 里调用 `URL.createObjectURL`，
  而 MV3 SW 不提供该 API —— 分片全部下完后才抛错，流量全废。
  改为：分片以 base64 经 content script 取回，转发给 offscreen 组装（SW 不再创建 Blob URL）。
- **offscreen 失败传不回 SW**：失败/取消原先只走 `sendResponse`，而 SW 只监听 `streamDownloadProgress`，
  因此会一直挂到 30 分钟超时，队列卡死。改为失败也通过消息响应返回，进度消息带 `taskId` 过滤。

### 状态机

- 取消改为标记式（`task.cancelled`）并保留在队列中，由 `finally` 统一推进下一个任务；
  此前直接删任务导致队列永久停摆，且取消后重下会复活僵尸任务、重复下载
- `taskId` 唯一化（`url#序号`），同一 URL 不再重复入队
- 队列持久化到 `storage.session`，SW 被回收时明确提示中断而非静默消失
- 下载真正落盘后才释放 Blob URL（此前可能截断大文件）

### 解析与容错

- `resolveUrl` 改用 WHATWG `new URL(url, base)`：修复协议相对 `//host`、大写 scheme、`../` 归一化
- `parseM3U8` 单趟扫描，多个 `EXT-X-MAP` 按出现位置入队
- `#EXT-X-KEY` 加密流与 `#EXT-X-BYTERANGE` 明确报错，不再静默产出打不开/重复的文件
- 任一分片失败即中止任务；content script 校验 `r.ok` 与 m3u8 正文，并加 30s 超时
- 播放列表获取失败时合并直连与代理两条原因，不再统一成「请刷新页面」

### UI

- popup 不再因为校验失败丢弃条目：读不到（CORS/403/超时）的条目标记「受限」仍可下载，交给后台回退链
- 校验口径改为按内容（`#EXTM3U` + `#EXTINF`/`#EXT-X-STREAM-INF`），不再看文件后缀
- 文件名清洗补上 `/` 等非法字符；跨标签页下载不再错用当前标签页标题
- popup 关闭期间发生的失败，重新打开时可见（`storage.session.lastError` + 徽标）

### 工程

- manifest：加 `minimum_chrome_version: 116`（`runtime.getContexts`），移除未使用的 `scripting` 权限与冗余的 `localhost` 主机权限
- 新增零依赖测试（`node --test`，15 个用例）：解析、主播放列表、分片失败、取消推进队列、代理路径、重复入队
- `background.js` 的 `DEBUG` 改为 `false`，与文档一致

### 代码量（本次实测）

| 文件 | 行数 |
|------|------|
| background.js | 778 |
| popup.js | 518 |
| offscreen.js | 265 |
| content.js | 75 |
| test/（3 个文件） | 506 |

> 注：2026-02-09 那条记录里的「代码量对比」表格与仓库实际不符，以本表为准。

---

## [2026-02-09] — 重构：精简代码、统一日志、清理废弃模块

### 核心变更
- **background.js**：删除离线缓存系统、传统 blob 下载路径、`downloadWithResume`/`handleDownloadErrorFallback` 等废弃代码；统一消息处理为 switch；修复 `progressPort` 重复声明；使用 `chrome.storage.session` 持久化 detectedUrls 解决 SW 休眠后数据丢失
- **popup.js**：删除 `filterCheckbox`/`testStreamBtn` 等死代码；修复 `videoUrlsOrgin` 未定义变量；拆分 `validateM3u8UrlAndGetDuration` 为 `validateM3u8` + `parseDuration`
- **offscreen.js**：删除 `handleTestConnection` 重复定义、`reportProgress` 死函数、过时注释
- **content.js**：删除 `MutationObserver`/`autoDetectWithRetry`，改为纯被动响应
- **manifest.json**：移除 `debugger` 权限、`debug.js` content_script 注入、过时的 `web_accessible_resources`
- **debug.js**：删除（首行即 `return;` 已废弃）
- **文档**：9 个 MD 文件合并为 2 个

### 统一日志系统
在所有 JS 文件顶部添加 `DEBUG` 标志，生产环境设为 `false` 一键关闭所有日志输出

---

## [2026-02-09] — 修复

- 使用 `chrome.storage.session` 持久化 detectedUrls，解决 SW 休眠后打开 popup 有时无数据的问题；getDetectedUrls 无内存时从 session 恢复 (background.js)
- 移除 background.js 中的 ES module import，改为本文件内声明常量，避免「Cannot use import statement outside a module」报错 (background.js)

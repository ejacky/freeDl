# M3u8DurationFix — 修复 m3u8 时长计算偏大

## 背景 / 问题
- 现象：页面上实际约 50 分钟的视频，在弹窗里被计算成约 1 小时 41 分钟（偏大）。
- 当前实现位置：`popup.js` 中 `validateM3u8UrlAndGetDuration()` 对 m3u8 内容做解析并计算时长（参考 `@popup.js:156-250`）。
- 初步判断根因：遍历行时同时使用了两套算法并叠加：
  - 发现 `#EXT-X-TARGETDURATION` 时在 `totalDuration === 0` 条件下先用 `targetDuration * segmentCount` 做估算；
  - 后续遇到 `#EXTINF` 又继续累加真实片段时长；
  - 造成“估算值 + 真实值”叠加，从而偏大。

## 目标
- **主目标**：在 popup 中显示的 m3u8 时长与实际播放时长更一致，避免偏大。
- **稳定性目标**：对 master playlist / media playlist / 缺失 EXTINF 的 playlist 都能给出合理结果（准确或明确降级）。

## 成功标准（验收）
- 对于包含 `#EXTINF` 的 media playlist：
  - 时长 = 所有 `#EXTINF` 之和（允许极小误差，例如几秒级）。
- 对于不包含 `#EXTINF`、但能通过其它 marker 判定为 m3u8 的情况：
  - 仅在确实无 `#EXTINF` 时，才用 `#EXT-X-TARGETDURATION` 做估算；
  - 不得出现“同时估算 + 再累加”的双计。
- 对于 master playlist（多码率、只含 `#EXT-X-STREAM-INF` + 子 m3u8）：
  - 弹窗显示 **未知**（不额外请求子播放列表）。

## 已确认的产品决策
- master playlist：显示 `未知`（不递归请求子 m3u8）。
- 仅能估算（无 EXTINF）：不需要在 UI 上标注“估算”。
- 问题样例：你提供的内容属于 **media playlist**（含 `#EXTINF` + `.ts` 片段），应只用 EXTINF 求和，不能叠加 TARGETDURATION 估算。

## 验收样例（来自用户复现）
给定如下 media playlist（节选）：

```
#EXTM3U
#EXT-X-TARGETDURATION:20
#EXTINF:20.000,
seg-1-v1-a1.ts
#EXTINF:20.000,
seg-2-v1-a1.ts
...
```

则时长计算应为：\(\sum EXTINF\)（例如 22 段 * 20s = 440s = 7:20），不允许先用 TARGETDURATION 估算再叠加 EXTINF。

## 范围
- **In scope**
  - 修改 `popup.js` 中的时长计算逻辑（优先在不改 UI 的前提下修复算法）。
  - 必要时增加少量日志/注释，便于诊断。
- **Out of scope**
  - 下载流程、后台检测逻辑、offscreen 下载流处理等。
  - 对 m3u8 的深度解析（例如递归拉取 variant playlist 计算时长），除非你明确需要。

## 技术方案（候选）
### 方案 A（推荐）：两阶段解析，优先 EXTINF
- 第 1 遍扫描：
  - 收集所有 EXTINF duration（若存在）。
  - 记录 targetDuration（若存在）。
  - 统计片段行数量（非 `#` 行，且不是 `.m3u8` variant 指向时）。
- 第 2 步决定结果：
  - 若 EXTINF 总和 > 0：使用 EXTINF 总和。
  - 否则若 targetDuration 有效且片段数量 > 0：使用 targetDuration * 片段数量。
  - 否则：duration = null（未知）。

### 方案 B：仅使用 EXTINF（最严格）
- 缺点：对无 EXTINF 的 playlist 全部显示未知。

## 风险 / 注意事项
- 仅靠 master playlist 无法推断最终播放时长（需要额外请求子 playlist，甚至选择特定码率）。
- `TARGETDURATION` 本身是“最大片段时长”，用来估算会偏大/偏小，属于降级方案。

## 需要你确认的问题
1. **master playlist**（只含多个子 m3u8）时，popup 里你希望显示：
   - A. `未知`
   - B. `主播放列表（无法直接计算时长）`
   - C. 继续请求第一个/最高带宽的子 m3u8 计算（会多一次网络请求）
2. 对于**估算**出来的时长（无 EXTINF 只能用 TARGETDURATION），是否需要在 UI 上标注“估算”？
3. 你遇到“50min 算成 1h41m”的那条 m3u8，属于：
   - A. media playlist（含 EXTINF）
   - B. master playlist（含 STREAM-INF 指向子 m3u8）
   - C. 不确定（可贴前 30 行内容更快确认）


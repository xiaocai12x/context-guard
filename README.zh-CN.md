# Context Guard

[English](./README.md) | **简体中文**

专为 **Google Antigravity**（桌面 App 与 CLI）打造的确定性上下文保护插件——零外部依赖、零遥测、跨平台纯 Node.js。

## 为什么需要 Context Guard？

长链路开发对话通常有两大痛点：

1. **命令输出污染上下文**：未过滤的目录扫描、大范围搜索、长日志或批量 Git/API 输出很容易触发截断并塞满上下文。
2. **被动硬压缩太晚且不可控**：在 Antigravity 中使用 Gemini 4 Neon / Helium 等模型时，服务端默认自动压缩线约在 **512K tokens**。但在到达 512K 之前（约 **350K+ tokens**），一旦中途停顿导致缓存失效，单步重算成本与延迟就会明显跳涨；而一旦撞上被动硬压缩，历史细节会被不可控地压丢。

**Context Guard** 基于 Antigravity 原生插件机制（`rules/AGENTS.md` + `PreInvocation` / `Stop` 生命周期 Hook + 本地 `ConversationService`）构成完整闭环：

- **防命令截断约束**（`rules/AGENTS.md`）：要求 Agent 扫描大目录、查长日志或跑批量命令时先在脚本内筛选聚合，只打印摘要或 Top N 条，并内置 Windows PowerShell 5.1 单引号 here-string 管道防坑约束，避免内联脚本引号语法报错。
- **确定性自动换对话 + 单轮中途软刹车**（`hooks/context-guard.mjs`）：实时解析 `transcript.jsonl` 统计活跃 token、图片数与自动压缩次数：
  - 达到 **`280K` tokens** 或 **`30` 张图** → 界面显示一行零 token 进度提醒。
  - 达到 **`350K` tokens**、**`45` 张图** 或 **`1` 次压缩** → 在回合/后台唤醒及单轮每 4 步抽检时注入一次轻量收口软刹车，提醒模型完成当前最小原子步骤后立刻停下汇报；待进入 idle（`Stop` Hook）后自动写出精简 `HANDOFF.md`、完整带走上一轮回复，并新建同项目同模型的 `[Part N]` / `[续N]` 新对话。
- **旧对话安全归档与防写叉封存**：通过 `pendingArchive` 队列 + `scripts/archive-pending.mjs`，在新对话首轮并行将已结束的旧对话归档（既不会自杀取消当前轮次，也不会被 Windows Job Object 回收子进程）；同时封存旧对话，误发消息时会立即拦截并给出新对话直达链接。
- **Before / After 效果复盘**（`scripts/evaluate-impact.mjs`）：一键固化安装前基线，使用一段时间后按「逻辑任务」归并连续接力对话，诚实对比命令截断率、报错率、上下文水位、压缩次数、单步耗时与冷启动重读税。

## 工作流示意

```mermaid
flowchart LR
    A["当前对话"] -->|"PreInvocation Hook（回合起点 + 每 4 步抽检）"| B{"实时水位检查"}
    B -->|"< 280K"| A
    B -->|"280K–349K（或 30+ 图）"| C["零 Token 进度提示"]
    B -->|">= 350K / 45 图 / 1 次压缩"| D["上限预警 + 轻量收口软刹车"]
    D -->|"本轮回复完（Stop Hook）"| E["写 HANDOFF.md + 带走上一轮回复"]
    E --> F["新建同项目同模型 [Part N] / [续N] 新对话"]
    F --> G["封存旧对话并加入归档队列"]
    G --> H["新对话首轮：读摘要 + 并行归档旧对话"]
```

## 双机 5.5 天真实生产实测

使用 `scripts/evaluate-impact.mjs` 在两台日常主力开发机上连续实测 5.5 天（连续接力对话均归并回同一逻辑任务计总账）：

- **机器 A（游戏 / UI 开发）**：改造后 59 会话 → 归并为 12 个逻辑任务（9 重任务，47 次交接，5,333 步）
- **机器 B（后端 / 运维开发）**：改造后 17 会话 → 归并为 6 个逻辑任务（2 重任务，11 次交接，1,921 步）

| 指标 | 机器 A（改造前 → 改造后） | 机器 B（改造前 → 改造后） |
|---|---:|---:|
| 重任务被动硬压缩次数 | 3.08 → **0.67（-78%）** | 2.13 → **0.50（-77%）** |
| 平均活跃上下文 | 278K → **230K（-48K）** | 282K → **220K（-62K）** |
| P90 活跃上下文 | 466K → **378K（-87K）** | 468K → **374K（-94K）** |
| ≥350K 高位步骤占比 | 35.0% → **16.9%** | 35.8% → **15.0%** |
| 单步耗时（中位 / P90） | 19s / 51s → **14s / 44s** | 19s / 70s → **17s / 47s** |
| 命令输出截断率 | 19.01% → **14.42%（-4.59pp）** | 10.78% → **6.16%（-4.62pp）** |
| 归档 / 封存可靠性与 Hook 耗时 | **52 / 52（100%）**，9–28 ms | **16 / 16（100%）**，2.7–5.5 ms |

> **实测暴露问题及 `v1.1.0` 针对性修复**：
> 1. 强约束命令过滤后，Windows PowerShell 5.1 下的双引号内联脚本（`python -c "..."` / `node -e "..."`）转义报错明显增多 → `v1.1.0` 在 `rules/AGENTS.md` 补充了单引号 here-string 管道防坑约束。
> 2. 残余的 ~22% 硬压缩全部来自「单轮超长自治」或「后台命令链式唤醒」在进入 `Stop` 前直接冲穿 512K → `v1.1.0` 新增单轮中途 + 唤醒轻量软刹车，并将默认图片阈值放宽至 `30 / 45`（机器 A 508 张图零误切）。

## 安装方式

### 环境要求

- **Google Antigravity**（App 或 CLI）
- **Node.js >= 18**（`node` 在 `PATH` 中可用）

### 方式一：通过 Antigravity CLI 安装（推荐）

```bash
agy plugin install https://github.com/xiaocai12x/context-guard
```

### 方式二：直接克隆到全局插件目录

**macOS / Linux：**

```bash
git clone https://github.com/xiaocai12x/context-guard.git ~/.gemini/config/plugins/context-guard
```

**Windows (PowerShell)：**

```powershell
git clone https://github.com/xiaocai12x/context-guard.git "$env:USERPROFILE\.gemini\config\plugins\context-guard"
```

> 插件放入目录后下一轮即自动生效；若桌面 App 的 **Plugins > Installed** 页面未立即显示，刷新界面或重启一次 App 即可。

### 推荐第一步：固化改造前基线

装完后立刻拍一张历史数据快照，方便 3–7 天后对比真实收益：

```powershell
# Windows (PowerShell)
node "$env:USERPROFILE\.gemini\config\plugins\context-guard\scripts\evaluate-impact.mjs" --save-baseline

# macOS / Linux
node ~/.gemini/config/plugins/context-guard/scripts/evaluate-impact.mjs --save-baseline
```

正常使用一周后，去掉 `--save-baseline` 运行即可输出 Before vs After 对比表：

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\context-guard\scripts\evaluate-impact.mjs"
```

## 配置说明

默认配置位于 [`config.json`](./config.json)。为了让你的自定义配置在更新插件（`git pull` 或重装）时不被覆盖，建议在独立数据目录写入覆盖配置：

- **Windows**：`%USERPROFILE%\.gemini\config\context-guard-data\config.json`
- **macOS / Linux**：`~/.gemini/config/context-guard-data/config.json`

修改后**下一轮立即生效，无需重启**。

| 配置项 | 默认值 | 说明 |
|---|---:|---|
| `enabled` | `true` | 插件总开关 |
| `language` | `"en"` | 提示语、标题前缀与摘要模板语言（`"en"` 为 `[Part N]`，`"zh"` 为 `[续N]`） |
| `tokenWarning` | `280000` | 零 token 进度预警线（约 512K 的 55%） |
| `tokenHandoff` | `350000` | 自动换对话阈值（约 512K 的 68%，卡在缓存失效成本陡增拐点前） |
| `tokenEscalation` | `430000` | 若对话继续增长时的二次强制换对话线 |
| `imageWarning` | `30` | 上下文图片数预警线 |
| `imageHandoff` | `45` | 上下文图片数自动换对话阈值 |
| `maxCheckpoints` | `1` | 触发服务端自动压缩 N 次后自动换对话 |
| `midTurnCheckInterval` | `4` | 单轮中途每 N 次模型调用抽检一次水位（设为 `0` 关闭中途抽检） |
| `softBrakeEnabled` | `true` | 到达上限时是否注入轻量收口 `systemMessage`，避免单轮长自治或后台链式唤醒冲穿 512K |
| `autoCreateContinuation` | `true` | 是否自动调用本地 `ConversationService` 新建续接对话 |
| `archiveSourceOnHandoff` | `true` | 是否在新对话首轮自动归档旧对话 |
| `sealSourceOnHandoff` | `true` | 是否封存旧对话防误发写叉 |
| `optOutKeywords` | `[]` | 可选：本轮跳过换对话关键词（如 `["跳过交接"]`） |
| `unsealKeywords` | `[]` | 可选：强行解锁已封存旧对话的关键词（如 `["解锁旧会话"]`） |

中文界面覆盖示例（`~/.gemini/config/context-guard-data/config.json`）：

```json
{
  "language": "zh",
  "tokenWarning": 280000,
  "tokenHandoff": 350000,
  "tokenEscalation": 430000
}
```

## 运行态数据与隐私

所有运行态数据均存放在仓库之外的 `~/.gemini/config/context-guard-data/`（可通过环境变量 `CONTEXT_GUARD_DATA_DIR` 自定义）：

- `handoff_index.json`：本地接力族谱链、封存记录与待归档队列
- `last_run.json`：最近 20 条 Hook 心跳日志
- `baseline.json`：你本机固化的改造前指标基线

插件零外部请求、零遥测，新建与归档对话仅调用 Antigravity 本地回环 `ConversationService` 接口。

## 测试与校验

```bash
# 运行自动化冒烟测试（使用临时隔离目录，不碰真实数据）
node --test test/smoke.test.mjs

# 使用 Antigravity CLI 严格校验插件结构
agy plugin validate --strict .
```

## 开源协议

[MIT](./LICENSE)

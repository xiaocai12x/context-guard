# Context Guard

**English** | [简体中文](./README.zh-CN.md)

Deterministic context protection for **Google Antigravity** (App & CLI) — zero external dependencies, zero telemetry, cross-platform Node.js.

## Why Context Guard?

Long agentic coding sessions suffer from two compounding problems:

1. **Command output bloat**: Unfiltered directory scans, large git diffs, or verbose test logs truncate into `output.txt` and pollute active context.
2. **Late, uncontrolled auto-compaction**: On models like Gemini 4 Neon / Helium inside Antigravity, server-side auto-compaction triggers near **~512K tokens**. Well before 512K (around **350K+ tokens**), prompt cache misses become expensive and latency climbs; once auto-compaction hits, details are compressed without letting you control what stays.

**Context Guard** solves this natively using Antigravity's plugin system (`rules/AGENTS.md` + `PreInvocation` / `Stop` lifecycle hooks + local `ConversationService`):

- **Output-filtering rule** (`rules/AGENTS.md`): Instructs the agent to filter and aggregate large command outputs in-command so only summaries or Top-N hits enter context, including Windows PowerShell 5.1 here-string quoting guardrails to prevent inline script syntax errors.
- **Deterministic auto-handoff + mid-turn soft brake** (`hooks/context-guard.mjs`): Monitors live token count, image count, and compaction count directly from `transcript.jsonl`:
  - At **`280K` tokens** or **`30` images** → shows a zero-token progress banner in the UI.
  - At **`350K` tokens**, **`45` images**, or **`1` compaction** → injects a lightweight wrap-up soft brake (checked both on turn/background-task wakeup and every 4 mid-turn invocations) so long autonomous runs finish their current minimal step cleanly; once idle (`Stop` hook), automatically writes a structured `HANDOFF.md`, preserves your last answer, and creates a fresh `[Part N]` continuation conversation in the same project & model.
- **Safe source archiving & split-brain sealing**: Queues the finished source conversation for archiving (`scripts/archive-pending.mjs`) on the first turn of the continuation conversation (avoiding self-cancellation and Windows Job Object subprocess termination) and seals the old thread so accidental messages immediately link you to the new one.
- **Before/After impact measurement** (`scripts/evaluate-impact.mjs`): Snapshots your pre-install baseline and compares command truncation rate, error rate, active context size, compactions, step latency, and cold-start reread tax — merging multi-part handoff chains into a single logical task for honest accounting.

## How It Works

```mermaid
flowchart LR
    A["Active Session"] -->|"PreInvocation Hook (Turn Start + Every 4 Steps)"| B{"Usage Check"}
    B -->|"< 280K"| A
    B -->|"280K–349K (or 30+ imgs)"| C["Zero-Token Progress Banner"]
    B -->|">= 350K / 45 imgs / 1 compaction"| D["Banner + Soft-Brake Wrap-Up"]
    D -->|"After Reply (Stop Hook)"| E["Write HANDOFF.md + Carry Last Reply"]
    E --> F["Create [Part N] Session (Same Project & Model)"]
    F --> G["Seal Old Session & Queue Archive"]
    G --> H["New Session Turn 1: Read HANDOFF.md + Archive Old Session"]
```

## Real-World 5.5-Day Benchmarks (2 Workstations)

Measured with `scripts/evaluate-impact.mjs` across 5.5 days of production development on two Windows workstations (multi-part handoff chains merged back into single logical tasks):

- **Workstation A (Game / UI Dev)**: 59 post-install sessions → 12 logical tasks (9 heavy, 47 handoffs, 5,333 steps)
- **Workstation B (Backend / Ops Dev)**: 17 post-install sessions → 6 logical tasks (2 heavy, 11 handoffs, 1,921 steps)

| Metric | Workstation A (Before → After) | Workstation B (Before → After) |
|---|---:|---:|
| Forced auto-compactions / heavy task | 3.08 → **0.67 (-78%)** | 2.13 → **0.50 (-77%)** |
| Avg active context tokens | 278K → **230K (-48K)** | 282K → **220K (-62K)** |
| P90 active context tokens | 466K → **378K (-87K)** | 468K → **374K (-94K)** |
| Heavy steps `>= 350K` tokens | 35.0% → **16.9%** | 35.8% → **15.0%** |
| Step latency (median / P90) | 19s / 51s → **14s / 44s** | 19s / 70s → **17s / 47s** |
| Command output truncation rate | 19.01% → **14.42% (-4.59pp)** | 10.78% → **6.16% (-4.62pp)** |
| Archive & seal reliability | **52 / 52 (100%)**, 9–28 ms hook | **16 / 16 (100%)**, 2.7–5.5 ms hook |

> **What we learned & fixed in `v1.1.0`**:
> 1. Strict output filtering initially increased Windows PowerShell 5.1 inline quoting errors (`python -c "..."` / `node -e "..."`); `v1.1.0` adds explicit single-quoted here-string piping guidance in `rules/AGENTS.md`.
> 2. The remaining ~22% residual compactions came from single-turn long autonomous runs and chained background-task wakeups overshooting 350K before `Stop` could fire; `v1.1.0` adds the mid-turn & wakeup soft brake and raises default image limits to `30 / 45` (zero false triggers across 508 images on Workstation A).

## Installation

### Requirements

- **Google Antigravity** (App or CLI)
- **Node.js >= 18** (`node` available on `PATH`)

### Option 1: Install via Antigravity CLI (Recommended)

```bash
agy plugin install https://github.com/xiaocai12x/context-guard
```

### Option 2: Clone into Global Plugins Directory

**macOS / Linux:**

```bash
git clone https://github.com/xiaocai12x/context-guard.git ~/.gemini/config/plugins/context-guard
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/xiaocai12x/context-guard.git "$env:USERPROFILE\.gemini\config\plugins\context-guard"
```

> Antigravity discovers new plugins automatically on the next turn. If the plugin does not appear immediately under **Plugins > Installed** in the desktop App, refresh the UI or restart Antigravity.

### Recommended First Step: Capture Your Baseline

Right after installing, snapshot your historical metrics so you can compare Before vs. After in a week:

```bash
# macOS / Linux
node ~/.gemini/config/plugins/context-guard/scripts/evaluate-impact.mjs --save-baseline

# Windows (PowerShell)
node "$env:USERPROFILE\.gemini\config\plugins\context-guard\scripts\evaluate-impact.mjs" --save-baseline
```

After 3–7 days of normal work, run without `--save-baseline` to generate a Markdown comparison report:

```bash
node ~/.gemini/config/plugins/context-guard/scripts/evaluate-impact.mjs
```

## Configuration

Default settings live in [`config.json`](./config.json). To keep your personal overrides intact across plugin updates (`git pull` or reinstall), create an override file at:

- **macOS / Linux**: `~/.gemini/config/context-guard-data/config.json`
- **Windows**: `%USERPROFILE%\.gemini\config\context-guard-data\config.json`

Changes take effect on the very next turn (no restart needed).

| Key | Default | Description |
|---|---:|---|
| `enabled` | `true` | Master enable/disable switch |
| `language` | `"en"` | UI banner, title prefix, and handoff wording (`"en"` for `[Part N]`, `"zh"` for `[续N]`) |
| `tokenWarning` | `280000` | Show zero-token progress banner (`~55%` of 512K) |
| `tokenHandoff` | `350000` | Trigger automatic handoff after reply (`~68%` of 512K, right before the cache-miss cost knee) |
| `tokenEscalation` | `430000` | Escalation re-trigger threshold if a conversation keeps growing |
| `imageWarning` | `30` | Show progress banner after N active images in context |
| `imageHandoff` | `45` | Trigger automatic handoff after N active images |
| `maxCheckpoints` | `1` | Trigger automatic handoff after N server-side auto-compactions |
| `midTurnCheckInterval` | `4` | Check active tokens every N mid-turn model invocations (`0` disables mid-turn checks) |
| `softBrakeEnabled` | `true` | Inject a brief wrap-up `systemMessage` once limits are crossed so long turns stop cleanly |
| `autoCreateContinuation` | `true` | Automatically create the continuation session via local `ConversationService` |
| `archiveSourceOnHandoff` | `true` | Automatically archive the finished source conversation on Turn 1 of the new session |
| `sealSourceOnHandoff` | `true` | Block accidental prompts in the old session and show a direct link to the successor |
| `optOutKeywords` | `[]` | Optional user keywords that skip handoff for the current turn (e.g. `["skip handoff"]`) |
| `unsealKeywords` | `[]` | Optional user keywords that unlock a sealed conversation (e.g. `["unseal"]`) |

Example override for Chinese UI and looser thresholds (`~/.gemini/config/context-guard-data/config.json`):

```json
{
  "language": "zh",
  "tokenWarning": 320000,
  "tokenHandoff": 400000,
  "tokenEscalation": 460000
}
```

## Runtime Data & Privacy

All runtime state is stored **outside** the plugin repository in `~/.gemini/config/context-guard-data/` (overrideable via `CONTEXT_GUARD_DATA_DIR`):

- `handoff_index.json` — local lineage chains, seal pointers, and pending archive queue
- `last_run.json` — last 20 hook heartbeats for debugging
- `baseline.json` — your saved pre-install metrics snapshot

Nothing is ever uploaded or sent to external servers. Continuation creation and archiving talk exclusively to Antigravity's local loopback `ConversationService` using session-scoped environment variables (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`).

## Testing & Validation

```bash
# Run automated smoke tests (isolated temp data directory, touches no real data)
node --test test/smoke.test.mjs

# Validate plugin structure with Antigravity CLI
agy plugin validate --strict .
```

## Notes & Compatibility

- Depends on Antigravity lifecycle hooks (`PreInvocation`, `Stop`) and the local `product.v1.ConversationService` HTTP+JSON endpoint documented by Antigravity's built-in `conversations` skill.
- Subagent and worker transcripts are automatically ignored so background subagents never trigger handoffs.
- Local plugin hooks run in local Antigravity App and CLI sessions (not cloud-only remote sessions).

## License

[MIT](./LICENSE)

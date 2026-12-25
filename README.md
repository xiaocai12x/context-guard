# Context Guard

**English** | [简体中文](./README.zh-CN.md)

Deterministic context protection for **Google Antigravity** (App & CLI) — zero external dependencies, zero telemetry, cross-platform Node.js.

## Why Context Guard?

Long agentic coding sessions suffer from two compounding problems:

1. **Command output bloat**: Unfiltered directory scans, large git diffs, or verbose test logs truncate into `output.txt` and pollute active context.
2. **Late, uncontrolled auto-compaction**: On models like Gemini 4 Neon / Helium inside Antigravity, server-side auto-compaction triggers near **~512K tokens**. Well before 512K (around **350K+ tokens**), prompt cache misses become expensive and latency climbs; once auto-compaction hits, details are compressed without letting you control what stays.

**Context Guard** solves this natively using Antigravity's plugin system (`rules/AGENTS.md` + `PreInvocation` / `Stop` lifecycle hooks + local `ConversationService`):

- **Output-filtering rule** (`rules/AGENTS.md`): Instructs the agent to filter and aggregate large command outputs in-command so only summaries or Top-N hits enter context.
- **Deterministic auto-handoff** (`hooks/context-guard.mjs`): Monitors live token count, image count, and compaction count directly from `transcript.jsonl`:
  - At **`280K` tokens** or **`12` images** → shows a zero-token progress banner in the UI.
  - At **`350K` tokens**, **`15` images**, or **`1` compaction** → once the current reply finishes (`Stop` hook), automatically writes a structured `HANDOFF.md`, preserves your last answer so you never have to scroll back, and creates a fresh `[Part N]` continuation conversation in the same project & model.
- **Safe source archiving & split-brain sealing**: Queues the finished source conversation for archiving (`scripts/archive-pending.mjs`) on the first turn of the continuation conversation (avoiding self-cancellation and Windows Job Object subprocess termination) and seals the old thread so accidental messages immediately link you to the new one.
- **Before/After impact measurement** (`scripts/evaluate-impact.mjs`): Snapshots your pre-install baseline and compares command truncation rate, error rate, active context size, compactions, step latency, and cold-start reread tax — merging multi-part handoff chains into a single logical task for honest accounting.

## How It Works

```mermaid
flowchart LR
    A["Active Session"] -->|"PreInvocation Hook"| B{"Usage Check"}
    B -->|"< 280K"| A
    B -->|"280K–349K (or 12+ imgs)"| C["Zero-Token Progress Banner"]
    B -->|">= 350K / 15 imgs / 1 compaction"| D["Imminent Handoff Banner"]
    D -->|"After Reply (Stop Hook)"| E["Write HANDOFF.md + Carry Last Reply"]
    E --> F["Create [Part N] Session (Same Project & Model)"]
    F --> G["Seal Old Session & Queue Archive"]
    G --> H["New Session Turn 1: Read HANDOFF.md + Archive Old Session"]
```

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
| `imageWarning` | `12` | Show progress banner after N active images in context |
| `imageHandoff` | `15` | Trigger automatic handoff after N active images |
| `maxCheckpoints` | `1` | Trigger automatic handoff after N server-side auto-compactions |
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

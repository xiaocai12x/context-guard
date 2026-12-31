# Context Guard — Global Context Protection Rules

## 1. Filter Large Outputs Before Printing

When scanning large codebases or directories, searching many files, inspecting bulk Git/API responses, or analyzing long logs, filter and aggregate inside a short shell, PowerShell, Python, or Node command so **only concise summaries or Top-N matches are printed** — never dump unbounded raw output into the conversation context.

- **Windows PowerShell 5.1 quoting guardrail**: Do not stuff multi-line scripts into double-quoted `python -c "..."`, `node -e "..."`, or `ssh host "..."` (nor pass POSIX `grep`/`base64` or unsupported `**` globstars to `Select-String` in PS 5.1). Pipe a single-quoted here-string instead: `@' ... '@ | python -`, `@' ... '@ | node`, or `@' ... '@ | ssh host bash -s`.

## 2. Automatic Handoff Protocol

When a lifecycle hook emits a `[CONTEXT_GUARD_HANDOFF]` (or `[自动换对话]`) directive, execute immediately without asking the user or continuing business edits:

1. Write a concise summary to the specified `HANDOFF.md` path (with `ArtifactMetadata`, `RequestFeedback: false`) in the same language as the conversation, keeping only 5 sections: **Goal**, **Changed Files**, **Finalized Decisions**, **Open Items**, and **Next Steps** (no raw logs or intermediate screenshots).
2. Run the `create-handoff-session.mjs` command provided by the hook instruction to create the continuation session and seal the current one.
3. End your reply with strictly the 2 lines specified by the hook (using the script's returned `markdownLink`).

## 3. Seamless First-Turn Continuation

When the opening user message starts with `Continue from previous conversation:` (or `继续上一对话：`) and provides a `Context summary:` (or `上下文摘要：`) file path:

1. Run two steps in parallel:
   - Read the summary file with `read_file` (do not inspect the old session's full transcript).
   - Archive the finished source session by running `archive-pending.mjs`:
     - Prefer the exact `node "..."` command provided in the `[CONTEXT_GUARD_ARCHIVE]` hook message (automatically resolves any install directory).
     - Fallback if not provided:
       - macOS / Linux: `node "$HOME/.gemini/config/plugins/context-guard/scripts/archive-pending.mjs"`
       - Windows PowerShell: `node "$env:USERPROFILE\.gemini\config\plugins\context-guard\scripts\archive-pending.mjs"`
       - (If installed in a workspace `.agents/plugins/context-guard/`, run that script path instead.)
2. Put the summary's `History:` (or `历史对话：`) link line verbatim as line 1 of your reply.
3. If the summary contains a `## Previous Reply` (or `## 上一轮回复`) section, present its core conclusions and plan clearly so the user never has to flip back to the previous thread.
4. Close with 1–2 sentences confirming handoff completion and waiting for the next instruction (do not modify project files before confirmation).

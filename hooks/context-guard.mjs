import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  escapeMdLinkText,
  getLastRunPath,
  isZh,
  loadConfig,
  loadIndex,
  saveIndex,
  toFileUrl,
  writeJsonAtomic,
} from '../scripts/lib/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_DIR = path.resolve(__dirname, '..');
const CREATE_SCRIPT_PATH = path.join(PLUGIN_DIR, 'scripts', 'create-handoff-session.mjs');
const ARCHIVE_SCRIPT_PATH = path.join(PLUGIN_DIR, 'scripts', 'archive-pending.mjs');

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

function unwrapArgString(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function analyzeTranscript(transcriptPath) {
  let text;
  try {
    text = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }

  if (!text || !text.trim()) return null;
  if (!text.includes('"USER_INPUT"')) return { isSubagent: true };

  const lines = text.split('\n');
  let hasAnyParsed = false;
  let hasUserInput = false;
  const dedupSteps = new Map();
  let truncatedCmds = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length < 2) continue;

    const isRelevant =
      line.includes('"PLANNER_RESPONSE"') ||
      line.includes('"CHECKPOINT"') ||
      line.includes('"USER_INPUT"');

    if (!isRelevant) {
      if (line.includes('"GENERIC"') && line.includes('truncated due to being too long')) {
        truncatedCmds++;
      }
      continue;
    }

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    hasAnyParsed = true;
    if (obj.type === 'GENERIC') {
      if (line.includes('truncated due to being too long')) truncatedCmds++;
      continue;
    }
    if (obj.type === 'USER_INPUT') {
      hasUserInput = true;
    }

    if (obj.type === 'PLANNER_RESPONSE' || obj.type === 'CHECKPOINT' || obj.type === 'USER_INPUT') {
      const key = typeof obj.step_index === 'number' ? obj.step_index : `line_${i}`;
      dedupSteps.set(key, obj);
    }
  }

  if (!hasAnyParsed) return null;
  if (!hasUserInput) return { isSubagent: true };

  const ordered = [...dedupSteps.entries()]
    .sort((a, b) => {
      const na = typeof a[0] === 'number' ? a[0] : Number.MAX_SAFE_INTEGER;
      const nb = typeof b[0] === 'number' ? b[0] : Number.MAX_SAFE_INTEGER;
      return na - nb;
    })
    .map(([, v]) => v);

  let activeTokens = 0;
  let peakTokens = 0;
  let checkpoints = 0;
  let activeImages = 0;
  let totalImages = 0;
  let latestModel = '';

  for (const step of ordered) {
    if (step.type === 'CHECKPOINT') {
      checkpoints++;
      activeImages = 0;
      continue;
    }

    if (step.type === 'USER_INPUT') {
      if (Array.isArray(step.media) && step.media.length > 0) {
        activeImages += step.media.length;
        totalImages += step.media.length;
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (typeof step.model === 'string' && step.model) {
        latestModel = step.model;
      }
      const totalTok = (Number(step.input_tokens) || 0) + (Number(step.cache_read_tokens) || 0);
      if (totalTok > 0) {
        activeTokens = totalTok;
        if (totalTok > peakTokens) peakTokens = totalTok;
      }
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (tc && tc.name === 'read_file' && tc.args) {
            const p = unwrapArgString(tc.args.Path || tc.args.path || '');
            if (p && IMAGE_EXT_RE.test(p)) {
              activeImages++;
              totalImages++;
            }
          }
        }
      }
    }
  }

  return {
    isSubagent: false,
    activeTokens,
    peakTokens,
    checkpoints,
    activeImages,
    totalImages,
    truncatedCmds,
    latestModel,
  };
}

function loadState(statePath, conversationId) {
  const fresh = {
    conversationId,
    warnedToken: false,
    warnedImage: false,
    lastImminentKey: '',
    lastSoftBrakeTokens: 0,
    lastTokenBucket: 0,
    lastCheckpointBucket: 0,
    lastImageBucket: 0,
    handoffCount: 0,
    lastHandoffAt: null,
    sealedTo: null,
    archiveHinted: false,
  };
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.conversationId === conversationId) {
      return { ...fresh, ...parsed };
    }
  } catch {
    // ignore
  }
  return fresh;
}

function saveState(statePath, state) {
  if (!statePath) return;
  try {
    writeJsonAtomic(statePath, state);
  } catch {
    // ignore
  }
}

function recordHeartbeat(entry) {
  try {
    const lastRunPath = getLastRunPath();
    let history = [];
    if (fs.existsSync(lastRunPath)) {
      const prev = JSON.parse(fs.readFileSync(lastRunPath, 'utf8'));
      if (Array.isArray(prev?.recent)) history = prev.recent;
    }
    history.unshift(entry);
    if (history.length > 20) history = history.slice(0, 20);
    writeJsonAtomic(lastRunPath, { latest: entry, recent: history });
  } catch {
    // ignore
  }
}

function formatK(tokens) {
  return `${Math.round(tokens / 1000)}K`;
}

function formatStatusLine(metrics, config) {
  if (isZh(config)) {
    return `${formatK(metrics.activeTokens)} / ${formatK(config.tokenHandoff)}，图片 ${metrics.activeImages} / ${config.imageHandoff}，压缩 ${metrics.checkpoints} / ${config.maxCheckpoints}`;
  }
  return `${formatK(metrics.activeTokens)} / ${formatK(config.tokenHandoff)} tokens, images ${metrics.activeImages} / ${config.imageHandoff}, compactions ${metrics.checkpoints} / ${config.maxCheckpoints}`;
}

function buildSoftBrakeMessage(statusLine, zh, isEscalation) {
  if (zh) {
    return isEscalation
      ? `[Context Guard 紧急收口] 当前已达高水位（${statusLine}）。请立刻结束当前最小原子步骤并汇报收口，严禁开启新子任务或下一轮后台命令，以便触发干净换对话。`
      : `[Context Guard 软刹车] 已达换对话上限（${statusLine}）。请完成当前最小原子步骤后立刻停下汇报收口，不要继续开启新子任务或后台命令，以便触发干净换对话。`;
  }
  return isEscalation
    ? `[Context Guard Urgent Wrap-up] High context watermark reached (${statusLine}). Finish your current minimal atomic step and wrap up immediately—do not start new subtasks or background commands so clean handoff can run.`
    : `[Context Guard Soft Brake] Context handoff limit reached (${statusLine}). Finish your current minimal atomic step and wrap up concisely without starting new subtasks or background commands so clean handoff can run.`;
}

function main() {
  const startedAt = performance.now();
  let rawInput = '';
  try {
    rawInput = fs.readFileSync(0, 'utf8');
  } catch {
    return emit({});
  }
  if (!rawInput || !rawInput.trim()) return emit({});

  let input;
  try {
    input = JSON.parse(rawInput);
  } catch {
    return emit({});
  }

  const config = loadConfig(PLUGIN_DIR);
  if (!config.enabled) return emit({});

  const zh = isZh(config);
  const eventName = input.hookEventName || '';
  const invocationNum = Number(input.invocationNum || 0);
  const conversationId = String(input.conversationId || '');
  const lastUser = String(input.lastUserInput || '').toLowerCase();

  if (eventName === 'PreInvocation') {
    if (invocationNum > 0) {
      const interval = Number(config.midTurnCheckInterval ?? 4);
      if (config.softBrakeEnabled === false || !Number.isFinite(interval) || interval <= 0) {
        return emit({});
      }
      if (invocationNum % interval !== 0) {
        return emit({});
      }
    }
  } else if (eventName === 'Stop') {
    if (input.terminationReason !== 'NO_TOOL_CALL') return emit({});
    if (input.continuationActive === true) return emit({});
    if (input.fullyIdle === false) return emit({});
  } else {
    return emit({});
  }

  const artifactDir =
    input.artifactDirectoryPath ||
    (input.transcriptPath ? path.resolve(path.dirname(input.transcriptPath), '..', '..') : '');
  const statePath = artifactDir ? path.join(artifactDir, 'scratch', '.context_guard_state.json') : '';
  const state = statePath ? loadState(statePath, conversationId) : null;

  const isTurnStartOrStop = eventName === 'Stop' || invocationNum === 0;
  const needIndex =
    isTurnStartOrStop &&
    ((config.sealSourceOnHandoff !== false && Boolean(conversationId)) ||
      (eventName === 'PreInvocation' && config.archiveSourceOnHandoff !== false));
  const index = needIndex ? loadIndex() : null;

  // Hard-seal guard on archived/handed-off conversations (turn start or stop only)
  if (config.sealSourceOnHandoff !== false && conversationId && isTurnStartOrStop) {
    const seal = index?.sealed?.[conversationId] || state?.sealedTo || null;

    if (seal && seal.successorId) {
      if (eventName === 'Stop') {
        return emit({});
      }

      if (eventName === 'PreInvocation') {
        const wantsUnseal =
          Array.isArray(config.unsealKeywords) &&
          config.unsealKeywords.some((kw) => kw && lastUser.includes(String(kw).toLowerCase()));

        if (wantsUnseal) {
          if (index.sealed[conversationId]) {
            delete index.sealed[conversationId];
            saveIndex(index);
          }
          if (state && statePath) {
            state.sealedTo = null;
            saveState(statePath, state);
          }
          recordHeartbeat({
            ts: new Date().toISOString(),
            event: eventName,
            conversationId,
            action: 'unsealed_by_user',
            successorId: seal.successorId,
            ms: +(performance.now() - startedAt).toFixed(1),
          });
        } else {
          const fallbackTitle = zh ? '新对话' : 'continuation conversation';
          const succLink = `[${escapeMdLinkText(seal.successorTitle || fallbackTitle)}](conversation://${seal.successorId})`;
          const handoffLink = seal.handoffPath
            ? zh
              ? `（[摘要](${toFileUrl(seal.handoffPath)})）`
              : ` ([HANDOFF.md](${toFileUrl(seal.handoffPath)}))`
            : '';
          const banner = zh
            ? `> 已转入新对话：**${succLink}**${handoffLink}`
            : `> Moved to continuation conversation: **${succLink}**${handoffLink}`;
          const errMsg = zh
            ? '请点击上方链接在新对话中继续。'
            : 'Click the link above to continue in the new conversation.';

          recordHeartbeat({
            ts: new Date().toISOString(),
            event: eventName,
            conversationId,
            action: 'sealed_block',
            successorId: seal.successorId,
            ms: +(performance.now() - startedAt).toFixed(1),
          });

          return emit({
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: '',
                  metadata: {
                    user_markdown: banner,
                  },
                },
              },
              {
                errorMessage: {
                  userMessage: errMsg,
                },
              },
            ],
            terminationBehavior: 'terminate',
          });
        }
      }
    }
  }

  // Inject exact runtime path to archive-pending.mjs on Turn 1 of a continuation session
  const pendingInjectSteps = [];
  if (
    eventName === 'PreInvocation' &&
    invocationNum === 0 &&
    config.archiveSourceOnHandoff !== false &&
    index &&
    Array.isArray(index.pendingArchive) &&
    index.pendingArchive.length > 0
  ) {
    const pendingOther = index.pendingArchive.filter((id) => id && id !== conversationId);
    const rootId = conversationId ? index.sessionToRoot?.[conversationId] : '';
    const isChainContinuation =
      Boolean(rootId) && pendingOther.some((id) => index.sessionToRoot?.[id] === rootId);
    const trimmedLastUser = lastUser.trimStart();
    const isHandoffPromptOpening =
      trimmedLastUser.startsWith('continue from previous conversation:') ||
      trimmedLastUser.startsWith('继续上一对话：');

    if (pendingOther.length > 0 && (isChainContinuation || isHandoffPromptOpening)) {
      const hintState = state || loadState(statePath, conversationId);
      if (!hintState.archiveHinted) {
        hintState.archiveHinted = true;
        saveState(statePath, hintState);
        const archiveHintText = zh
          ? `[CONTEXT_GUARD_ARCHIVE] 请与读取摘要并行运行归档脚本：\nnode "${ARCHIVE_SCRIPT_PATH}"`
          : `[CONTEXT_GUARD_ARCHIVE] Run this archive script in parallel with reading the summary:\nnode "${ARCHIVE_SCRIPT_PATH}"`;
        pendingInjectSteps.push({
          systemMessage: {
            systemMessage: archiveHintText,
          },
        });
      }
    }
  }

  if (eventName === 'Stop') {
    const optedOut =
      Array.isArray(config.optOutKeywords) &&
      config.optOutKeywords.some((kw) => kw && lastUser.includes(String(kw).toLowerCase()));
    if (optedOut) {
      recordHeartbeat({
        ts: new Date().toISOString(),
        event: eventName,
        conversationId,
        action: 'opt_out',
        ms: +(performance.now() - startedAt).toFixed(1),
      });
      return emit({});
    }
  }

  const transcriptPath =
    input.transcriptPath ||
    (artifactDir ? path.join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl') : '');

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    if (pendingInjectSteps.length > 0) {
      recordHeartbeat({
        ts: new Date().toISOString(),
        event: eventName,
        conversationId,
        action: 'archive_hint',
        ms: +(performance.now() - startedAt).toFixed(1),
      });
      return emit({ injectSteps: pendingInjectSteps });
    }
    return emit({});
  }

  const metrics = analyzeTranscript(transcriptPath);
  if (!metrics || metrics.isSubagent) {
    if (pendingInjectSteps.length > 0) {
      recordHeartbeat({
        ts: new Date().toISOString(),
        event: eventName,
        conversationId,
        action: 'archive_hint',
        ms: +(performance.now() - startedAt).toFixed(1),
      });
      return emit({ injectSteps: pendingInjectSteps });
    }
    return emit({});
  }

  const activeState = state || loadState(statePath, conversationId);

  const tokenBucket =
    metrics.activeTokens >= config.tokenEscalation
      ? 2
      : metrics.activeTokens >= config.tokenHandoff
        ? 1
        : 0;
  const checkpointBucket = metrics.checkpoints >= config.maxCheckpoints ? metrics.checkpoints : 0;
  const imageBucket =
    config.imageHandoff > 0 ? Math.floor(metrics.activeImages / config.imageHandoff) : 0;

  if (eventName === 'PreInvocation') {
    const optedOutThisTurn =
      Array.isArray(config.optOutKeywords) &&
      config.optOutKeywords.some((kw) => kw && lastUser.includes(String(kw).toLowerCase()));
    if (optedOutThisTurn) {
      return emit(pendingInjectSteps.length > 0 ? { injectSteps: pendingInjectSteps } : {});
    }

    const willTokenHandoff = tokenBucket > (activeState.lastTokenBucket || 0);
    const willCheckpointHandoff = checkpointBucket > (activeState.lastCheckpointBucket || 0);
    const willImageHandoff = imageBucket > (activeState.lastImageBucket || 0);
    const willHandoffThisTurn = willTokenHandoff || willCheckpointHandoff || willImageHandoff;

    const imminentKey = `${tokenBucket}:${checkpointBucket}:${imageBucket}`;
    const needImminentNotice = willHandoffThisTurn && activeState.lastImminentKey !== imminentKey;
    const needWakeupReminder =
      invocationNum === 0 &&
      willHandoffThisTurn &&
      !needImminentNotice &&
      config.softBrakeEnabled !== false &&
      metrics.activeTokens - (activeState.lastSoftBrakeTokens || 0) >= 30000;

    // Mid-turn checks (invocationNum > 0) only fire when crossing into a new imminent/escalation bucket
    // and never while a Stop-triggered handoff sequence is already underway.
    if (invocationNum > 0) {
      const recentHandoffMs = activeState.lastHandoffAt ? Date.now() - Date.parse(activeState.lastHandoffAt) : Infinity;
      if (!needImminentNotice || recentHandoffMs < 180000) {
        return emit({});
      }
      const statusLine = formatStatusLine(metrics, config);
      const isEscalation = tokenBucket >= 2;
      const banner = zh
        ? `> 已达上限（${statusLine}），完成当前步骤后将自动转入新对话。`
        : `> Context limit reached (${statusLine}) — will wrap up current step and auto-handoff.`;
      const brakeMsg = buildSoftBrakeMessage(statusLine, zh, isEscalation);

      activeState.lastImminentKey = imminentKey;
      activeState.lastSoftBrakeTokens = metrics.activeTokens;
      activeState.warnedToken = true;
      activeState.warnedImage = true;
      saveState(statePath, activeState);

      recordHeartbeat({
        ts: new Date().toISOString(),
        event: eventName,
        invocationNum,
        conversationId,
        activeTokens: metrics.activeTokens,
        activeImages: metrics.activeImages,
        checkpoints: metrics.checkpoints,
        action: isEscalation ? 'mid_turn_escalation_brake' : 'mid_turn_soft_brake',
        ms: +(performance.now() - startedAt).toFixed(1),
      });

      return emit({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: brakeMsg,
              metadata: {
                user_markdown: banner,
              },
            },
          },
        ],
      });
    }

    const needTokenWarn =
      metrics.activeTokens >= config.tokenWarning &&
      metrics.activeTokens < config.tokenHandoff &&
      !activeState.warnedToken;
    const needImageWarn =
      metrics.activeImages >= config.imageWarning &&
      metrics.activeImages < config.imageHandoff &&
      !activeState.warnedImage;

    if (!needImminentNotice && !needWakeupReminder && !needTokenWarn && !needImageWarn) {
      recordHeartbeat({
        ts: new Date().toISOString(),
        event: eventName,
        conversationId,
        activeTokens: metrics.activeTokens,
        activeImages: metrics.activeImages,
        checkpoints: metrics.checkpoints,
        action: pendingInjectSteps.length > 0 ? 'archive_hint' : 'noop',
        ms: +(performance.now() - startedAt).toFixed(1),
      });
      return emit(pendingInjectSteps.length > 0 ? { injectSteps: pendingInjectSteps } : {});
    }

    const statusLine = formatStatusLine(metrics, config);
    const isEscalation = tokenBucket >= 2;

    if (needWakeupReminder) {
      const brakeMsg = buildSoftBrakeMessage(statusLine, zh, isEscalation);
      activeState.lastSoftBrakeTokens = metrics.activeTokens;
      saveState(statePath, activeState);

      recordHeartbeat({
        ts: new Date().toISOString(),
        event: eventName,
        conversationId,
        activeTokens: metrics.activeTokens,
        activeImages: metrics.activeImages,
        checkpoints: metrics.checkpoints,
        action: 'wakeup_soft_brake',
        ms: +(performance.now() - startedAt).toFixed(1),
      });

      return emit({
        injectSteps: [
          ...pendingInjectSteps,
          {
            systemMessage: {
              systemMessage: brakeMsg,
            },
          },
        ],
      });
    }

    let banner = '';
    let modelMsg = '';
    let action = 'warn_banner';

    if (needImminentNotice) {
      activeState.lastImminentKey = imminentKey;
      activeState.lastSoftBrakeTokens = metrics.activeTokens;
      activeState.warnedToken = true;
      activeState.warnedImage = true;
      saveState(statePath, activeState);
      action = 'imminent_handoff_banner';
      banner = zh
        ? `> 已达上限（${statusLine}），本轮回复完会自动转入新对话。`
        : `> Context limit reached (${statusLine}) — will auto-handoff to a fresh conversation after this reply.`;
      if (config.softBrakeEnabled !== false) {
        modelMsg = buildSoftBrakeMessage(statusLine, zh, isEscalation);
      }
    } else {
      if (needTokenWarn) activeState.warnedToken = true;
      if (needImageWarn) activeState.warnedImage = true;
      saveState(statePath, activeState);
      banner = zh
        ? `> 上下文偏长（${statusLine}），到上限后会自动转入新对话。`
        : `> Context getting long (${statusLine}) — auto-handoff will trigger at the limit.`;
    }

    recordHeartbeat({
      ts: new Date().toISOString(),
      event: eventName,
      conversationId,
      activeTokens: metrics.activeTokens,
      activeImages: metrics.activeImages,
      checkpoints: metrics.checkpoints,
      action,
      ms: +(performance.now() - startedAt).toFixed(1),
    });

    return emit({
      injectSteps: [
        ...pendingInjectSteps,
        {
          systemMessage: {
            systemMessage: modelMsg,
            metadata: {
              user_markdown: banner,
            },
          },
        },
      ],
    });
  }

  // Stop hook: deterministic handoff
  const tokenTriggered = tokenBucket > (activeState.lastTokenBucket || 0);
  const checkpointTriggered = checkpointBucket > (activeState.lastCheckpointBucket || 0);
  const imageTriggered = imageBucket > (activeState.lastImageBucket || 0);

  if (!tokenTriggered && !checkpointTriggered && !imageTriggered) {
    recordHeartbeat({
      ts: new Date().toISOString(),
      event: eventName,
      conversationId,
      activeTokens: metrics.activeTokens,
      activeImages: metrics.activeImages,
      checkpoints: metrics.checkpoints,
      action: 'noop',
      ms: +(performance.now() - startedAt).toFixed(1),
    });
    return emit({});
  }

  const reasons = [];
  if (tokenTriggered) {
    const bound = tokenBucket >= 2 ? config.tokenEscalation : config.tokenHandoff;
    reasons.push(
      zh
        ? `上下文 ${formatK(metrics.activeTokens)} / ${formatK(bound)}`
        : `context ${formatK(metrics.activeTokens)} / ${formatK(bound)}`,
    );
  }
  if (imageTriggered) {
    reasons.push(
      zh
        ? `图片 ${metrics.activeImages} / ${config.imageHandoff}`
        : `images ${metrics.activeImages} / ${config.imageHandoff}`,
    );
  }
  if (checkpointTriggered) {
    reasons.push(
      zh
        ? `压缩 ${metrics.checkpoints} / ${config.maxCheckpoints}`
        : `compactions ${metrics.checkpoints} / ${config.maxCheckpoints}`,
    );
  }
  const triggerSummary = reasons.join(zh ? '，' : ', ');

  activeState.lastTokenBucket = Math.max(activeState.lastTokenBucket || 0, tokenBucket);
  activeState.lastCheckpointBucket = Math.max(activeState.lastCheckpointBucket || 0, checkpointBucket);
  activeState.lastImageBucket = Math.max(activeState.lastImageBucket || 0, imageBucket);
  activeState.handoffCount = (activeState.handoffCount || 0) + 1;
  activeState.lastHandoffAt = new Date().toISOString();
  saveState(statePath, activeState);

  const handoffPath = path.join(artifactDir, 'HANDOFF.md');
  const handoffUrl = toFileUrl(handoffPath);

  const instruction = zh
    ? [
        `[自动换对话] 原因：${triggerSummary}`,
        `请立即执行（不询问用户、不继续改业务代码）：`,
        `1. 用 write_file（Overwrite: true）将精简摘要写入 "${handoffPath}"（附带 ArtifactMetadata，RequestFeedback: false），只包含 5 节：## 目标、## 已改文件、## 定稿结论、## 未决项、## 下一步（严禁贴长日志或过程图）。`,
        config.autoCreateContinuation
          ? `2. 用 run_command 运行：\n   node "${CREATE_SCRIPT_PATH}" --handoff "${handoffPath}" --source "${conversationId}" --reason "${triggerSummary.replace(/"/g, "'")}"`
          : `2. （已关闭自动新建对话，仅输出摘要路径。）`,
        `3. 最终只用下面 2 行回复用户（直接填入脚本输出的 markdownLink），不要加多余解释：`,
        `   已转入新对话：**<markdownLink>**（旧对话将自动归档）`,
        `   摘要：[HANDOFF.md](${handoffUrl})`,
      ].join('\n')
    : [
        `[CONTEXT_GUARD_HANDOFF] Reason: ${triggerSummary}`,
        `Execute immediately (do not ask the user, do not continue business code edits):`,
        `1. Use write_file (Overwrite: true) to write a concise summary to "${handoffPath}" (with ArtifactMetadata, RequestFeedback: false) in the conversation's language, with strictly 5 sections: ## Goal, ## Changed Files, ## Finalized Decisions, ## Open Items, ## Next Steps (no raw logs or draft screenshots).`,
        config.autoCreateContinuation
          ? `2. Run via run_command:\n   node "${CREATE_SCRIPT_PATH}" --handoff "${handoffPath}" --source "${conversationId}" --reason "${triggerSummary.replace(/"/g, "'")}"`
          : `2. (Auto-create continuation is disabled; only report the summary path.)`,
        `3. End your reply with strictly these 2 lines (substituting the script's markdownLink), with no extra commentary:`,
        `   Moved to continuation conversation: **<markdownLink>** (the previous conversation will auto-archive)`,
        `   Summary: [HANDOFF.md](${handoffUrl})`,
      ].join('\n');

  recordHeartbeat({
    ts: new Date().toISOString(),
    event: eventName,
    conversationId,
    activeTokens: metrics.activeTokens,
    activeImages: metrics.activeImages,
    checkpoints: metrics.checkpoints,
    action: 'stop_takeover',
    reason: triggerSummary,
    ms: +(performance.now() - startedAt).toFixed(1),
  });

  return emit({
    decision: 'continue',
    reason: instruction,
  });
}

try {
  main();
} catch {
  emit({});
}

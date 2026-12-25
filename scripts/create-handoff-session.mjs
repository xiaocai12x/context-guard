import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  escapeMdLinkText,
  getBrainDirs,
  isZh,
  loadConfig,
  loadIndex,
  saveIndex,
  toFileUrl,
  writeJsonAtomic,
} from './lib/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') {
      args.dryRun = true;
    } else if (a === '--no-archive') {
      args.noArchive = true;
    } else if (a.startsWith('--') && i + 1 < argv.length) {
      args[a.slice(2)] = argv[++i];
    }
  }
  return args;
}

function stripRelayPrefix(rawTitle, zh) {
  let cleaned = String(rawTitle || '')
    .replace(/\s+/g, ' ')
    .trim();
  const fallback = zh ? '对话' : 'Conversation';
  if (!cleaned) return fallback;
  cleaned = cleaned.replace(/^\[(?:Part|续)\s*\d+\]\s*/i, '');
  cleaned = cleaned.replace(/\s*\((?:Part|续)\s*\d+\)\s*$/i, '');
  return cleaned.trim().slice(0, 60) || fallback;
}

function computeNextTitle(rawTitle, chainLength, zh) {
  const cleaned = String(rawTitle || '')
    .replace(/\s+/g, ' ')
    .trim();
  const base = stripRelayPrefix(cleaned, zh);

  let prevNum = 1;
  const mPrefix = cleaned.match(/^\[(?:Part|续)\s*(\d+)\]/i);
  const mSuffix = cleaned.match(/\((?:Part|续)\s*(\d+)\)\s*$/i);
  if (mPrefix) prevNum = Number(mPrefix[1]);
  else if (mSuffix) prevNum = Number(mSuffix[1]);

  const nextNum = Math.max(prevNum + 1, chainLength + 1, 2);
  return zh ? `[续${nextNum}] ${base}` : `[Part ${nextNum}] ${base}`;
}

function findTranscriptPath(sourceId, preferFull = false) {
  if (!sourceId) return '';
  const brainDirs = getBrainDirs();
  const names = preferFull
    ? ['transcript_full.jsonl', 'transcript.jsonl']
    : ['transcript.jsonl', 'transcript_full.jsonl'];
  for (const brainDir of brainDirs) {
    const logsDir = path.join(brainDir, sourceId, '.system_generated', 'logs');
    for (const n of names) {
      const p = path.join(logsDir, n);
      if (fs.existsSync(p)) return p;
    }
  }
  return '';
}

function extractSourceTranscriptContext(sourceId) {
  const result = { latestModel: '', lastUserPrompt: '', lastAssistantAnswer: '' };
  const p = findTranscriptPath(sourceId, true);
  if (!p) return result;

  try {
    const lines = fs.readFileSync(p, 'utf8').split('\n');
    const stepMap = new Map();
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!l || l.length < 2) continue;
      if (
        !l.includes('"type":"PLANNER_RESPONSE"') &&
        !l.includes('"type":"USER_INPUT"') &&
        !l.includes('"type":"SYSTEM_MESSAGE"')
      ) {
        continue;
      }
      let obj;
      try {
        obj = JSON.parse(l);
      } catch {
        continue;
      }
      const key = typeof obj.step_index === 'number' ? obj.step_index : `line_${i}`;
      stepMap.set(key, obj);
    }

    const ordered = [...stepMap.entries()]
      .sort((a, b) => {
        const na = typeof a[0] === 'number' ? a[0] : Number.MAX_SAFE_INTEGER;
        const nb = typeof b[0] === 'number' ? b[0] : Number.MAX_SAFE_INTEGER;
        return na - nb;
      })
      .map(([, v]) => v);

    let cutoffIdx = ordered.length;
    for (let i = ordered.length - 1; i >= 0; i--) {
      const s = ordered[i];
      if (
        s.type === 'SYSTEM_MESSAGE' &&
        (String(s.content || '').includes('[CONTEXT_GUARD_HANDOFF]') ||
          String(s.content || '').includes('[自动换对话]'))
      ) {
        cutoffIdx = i;
        break;
      }
    }

    for (let i = ordered.length - 1; i >= 0; i--) {
      const s = ordered[i];
      if (!result.latestModel && s.type === 'PLANNER_RESPONSE' && typeof s.model === 'string' && s.model) {
        result.latestModel = s.model;
      }
    }

    let fallbackAnswer = '';
    for (let i = cutoffIdx - 1; i >= 0; i--) {
      const s = ordered[i];
      if (s.type === 'PLANNER_RESPONSE' && typeof s.content === 'string' && s.content.trim().length > 0) {
        const hasTools = Array.isArray(s.tool_calls) && s.tool_calls.length > 0;
        if (!result.lastAssistantAnswer && !hasTools) {
          result.lastAssistantAnswer = s.content.trim();
        } else if (!fallbackAnswer) {
          fallbackAnswer = s.content.trim();
        }
      }
      if (!result.lastUserPrompt && s.type === 'USER_INPUT' && typeof s.content === 'string') {
        const m = s.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
        const extracted = (m ? m[1] : s.content).trim();
        if (extracted) result.lastUserPrompt = extracted;
      }
      if (result.lastAssistantAnswer && result.lastUserPrompt) break;
    }
    if (!result.lastAssistantAnswer && fallbackAnswer) {
      result.lastAssistantAnswer = fallbackAnswer;
    }
  } catch {
    // ignore
  }
  return result;
}

async function callConversationService(lsAddr, csrf, method, body) {
  const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}: ${text}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

function formatHistoryLinksLine(lineageEntries, handoffPath, zh) {
  const links = lineageEntries.map((entry, idx) => {
    const label = zh
      ? idx === 0
        ? '原对话'
        : `续${idx + 1}`
      : idx === 0
        ? 'Original'
        : `Part ${idx + 1}`;
    return `[${label}](conversation://${entry.id})`;
  });
  links.push(`[${zh ? '摘要' : 'Summary'}](${toFileUrl(handoffPath)})`);
  return `${zh ? '历史对话：' : 'History: '}${links.join(' · ')}`;
}

function injectLineageAndLastTurnIntoHandoff(handoffPath, lineageEntries, lastTurn, zh) {
  if (!fs.existsSync(handoffPath)) return { lastTurnFile: '' };
  let content = fs.readFileSync(handoffPath, 'utf8');

  content = content.replace(/<!-- CONTEXT_GUARD_LINEAGE_START -->[\s\S]*?<!-- CONTEXT_GUARD_LINEAGE_END -->\s*/g, '');
  content = content.replace(/<!-- CONTEXT_GUARD_LAST_TURN_START -->[\s\S]*?<!-- CONTEXT_GUARD_LAST_TURN_END -->\s*/g, '');

  const historyLine = formatHistoryLinksLine(lineageEntries, handoffPath, zh);
  const lineageBlock = [
    '<!-- CONTEXT_GUARD_LINEAGE_START -->',
    historyLine,
    '<!-- CONTEXT_GUARD_LINEAGE_END -->',
    '',
  ].join('\n');

  if (content.startsWith('# ')) {
    const firstNl = content.indexOf('\n');
    if (firstNl !== -1) {
      content = `${content.slice(0, firstNl + 1)}\n${lineageBlock}${content.slice(firstNl + 1).replace(/^\n+/, '')}`;
    } else {
      content = `${content}\n\n${lineageBlock}`;
    }
  } else {
    content = `${lineageBlock}${content}`;
  }

  let lastTurnFile = '';
  if (lastTurn && lastTurn.lastAssistantAnswer) {
    const artifactDir = path.dirname(handoffPath);
    lastTurnFile = path.join(artifactDir, 'LAST_TURN.md');
    const fullRecord = zh
      ? [
          '# 上一轮问答',
          '',
          '## 提问',
          lastTurn.lastUserPrompt || '（见原对话）',
          '',
          '## 回复',
          lastTurn.lastAssistantAnswer,
          '',
        ].join('\n')
      : [
          '# Previous Turn',
          '',
          '## Prompt',
          lastTurn.lastUserPrompt || '(see previous conversation)',
          '',
          '## Reply',
          lastTurn.lastAssistantAnswer,
          '',
        ].join('\n');
    fs.writeFileSync(lastTurnFile, fullRecord, 'utf8');

    const MAX_INLINE_CHARS = 6000;
    const inlineAnswer =
      lastTurn.lastAssistantAnswer.length > MAX_INLINE_CHARS
        ? zh
          ? `${lastTurn.lastAssistantAnswer.slice(0, MAX_INLINE_CHARS)}\n\n...（完整内容见 [LAST_TURN.md](${toFileUrl(lastTurnFile)})）`
          : `${lastTurn.lastAssistantAnswer.slice(0, MAX_INLINE_CHARS)}\n\n...(full reply in [LAST_TURN.md](${toFileUrl(lastTurnFile)}))`
        : lastTurn.lastAssistantAnswer;

    const lastTurnBlock = zh
      ? [
          '',
          '<!-- CONTEXT_GUARD_LAST_TURN_START -->',
          '## 上一轮回复',
          `- 提问：${(lastTurn.lastUserPrompt || '（见原对话）').replace(/\n+/g, ' ').slice(0, 300)}`,
          '',
          inlineAnswer,
          '<!-- CONTEXT_GUARD_LAST_TURN_END -->',
          '',
        ].join('\n')
      : [
          '',
          '<!-- CONTEXT_GUARD_LAST_TURN_START -->',
          '## Previous Reply',
          `- Prompt: ${(lastTurn.lastUserPrompt || '(see previous conversation)').replace(/\n+/g, ' ').slice(0, 300)}`,
          '',
          inlineAnswer,
          '<!-- CONTEXT_GUARD_LAST_TURN_END -->',
          '',
        ].join('\n');

    content = `${content.trimEnd()}\n${lastTurnBlock}`;
  }

  fs.writeFileSync(handoffPath, content, 'utf8');
  return { lastTurnFile };
}

function updateSourceScratchSeal(handoffPath, sourceId, sealRecord) {
  try {
    const artifactDir = path.dirname(handoffPath);
    const statePath = path.join(artifactDir, 'scratch', '.context_guard_state.json');
    let state = { conversationId: sourceId };
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed && typeof parsed === 'object') state = parsed;
    }
    state.sealedTo = sealRecord;
    writeJsonAtomic(statePath, state);
  } catch {
    // ignore
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(PLUGIN_DIR);
  const zh = args.lang ? String(args.lang).toLowerCase().startsWith('zh') : isZh(config);
  const handoffPath = args.handoff ? path.resolve(args.handoff) : '';
  const sourceId = args.source || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const reason = args.reason || (zh ? '已达上限' : 'limit reached');
  const dryRun = Boolean(args.dryRun);
  const shouldArchive = !args.noArchive && config.archiveSourceOnHandoff !== false;
  const shouldSeal = config.sealSourceOnHandoff !== false;

  if (!handoffPath) {
    console.error('Missing required argument: --handoff <path>');
    process.exit(1);
  }
  if (!dryRun && !fs.existsSync(handoffPath)) {
    console.error(`Handoff file does not exist: ${handoffPath}`);
    process.exit(1);
  }

  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!dryRun && (!lsAddr || !csrf)) {
    console.error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN in environment.');
    process.exit(1);
  }

  let projectId = process.env.ANTIGRAVITY_PROJECT_ID || '';
  let environmentId = '';
  let sourceTitle = args.sourceTitle || '';
  let sourceAnnotations = {};

  if (sourceId && lsAddr && csrf) {
    try {
      const conv = await callConversationService(lsAddr, csrf, 'GetConversation', {
        conversationId: sourceId,
      });
      if (conv?.metadata?.projectId) projectId = conv.metadata.projectId;
      if (conv?.metadata?.environmentId) environmentId = conv.metadata.environmentId;
      sourceTitle = conv?.annotations?.title || conv?.state?.summary || sourceTitle;
      sourceAnnotations = conv?.annotations || {};
    } catch (e) {
      console.error(`Warning: GetConversation failed (${e.message}), falling back to env.`);
    }
  }

  const index = loadIndex();
  const rootId = (sourceId && index.sessionToRoot[sourceId]) || sourceId || `root_${Date.now()}`;
  const existingChain = index.chains[rootId] || {
    rootId,
    baseTitle: stripRelayPrefix(sourceTitle, zh),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sessions: [],
  };

  // Slice strictly up to sourceId if it already exists in the chain (avoids leaking child nodes)
  const existingPos = sourceId ? existingChain.sessions.findIndex((s) => s.id === sourceId) : -1;
  const lineageBeforeNew =
    existingPos >= 0
      ? existingChain.sessions.slice(0, existingPos + 1).map((s) => ({ ...s }))
      : existingChain.sessions.map((s) => ({ ...s }));

  if (sourceId && existingPos < 0) {
    lineageBeforeNew.push({
      id: sourceId,
      title: sourceTitle || existingChain.baseTitle || (zh ? '原对话' : 'Original'),
      archived: false,
      handoffPath,
      endedAt: new Date().toISOString(),
      reason,
    });
  } else if (sourceId && existingPos >= 0) {
    const cur = lineageBeforeNew[existingPos];
    cur.handoffPath = handoffPath;
    cur.endedAt = new Date().toISOString();
    cur.reason = reason;
  }

  const nextTitle =
    args.title || computeNextTitle(sourceTitle || existingChain.baseTitle, lineageBeforeNew.length, zh);
  const srcCtx = extractSourceTranscriptContext(sourceId);
  const detectedModel = args.model || srcCtx.latestModel;
  const prevTitle = sourceTitle || existingChain.baseTitle || (zh ? '上一对话' : 'Previous conversation');
  const historyLine = formatHistoryLinksLine(lineageBeforeNew, handoffPath, zh);

  const handoffPrompt = zh
    ? [
        sourceId
          ? `继续上一对话：[${escapeMdLinkText(prevTitle)}](conversation://${sourceId})`
          : '继续上一对话',
        `上下文摘要：${handoffPath}`,
      ].join('\n')
    : [
        sourceId
          ? `Continue from previous conversation: [${escapeMdLinkText(prevTitle)}](conversation://${sourceId})`
          : 'Continue from previous conversation',
        `Context summary: ${handoffPath}`,
      ].join('\n');

  const basePayload = {
    title: nextTitle,
    tags: ['context-guard-handoff'],
    prompt: [{ text: handoffPrompt }],
  };
  if (projectId) {
    basePayload.projectId = projectId;
    if (environmentId) basePayload.environmentId = environmentId;
  }

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          language: zh ? 'zh' : 'en',
          rootId,
          shouldArchive,
          shouldSeal,
          detectedModel: detectedModel || '(default)',
          historyLine,
          capturedLastQuestion: srcCtx.lastUserPrompt.slice(0, 120),
          capturedLastAnswerChars: srcCtx.lastAssistantAnswer.length,
          markdownLinkPreview: `[${escapeMdLinkText(nextTitle)}](conversation://<newId>)`,
          payload: detectedModel ? { ...basePayload, model: detectedModel } : basePayload,
        },
        null,
        2,
      ),
    );
    return;
  }

  const { lastTurnFile } = injectLineageAndLastTurnIntoHandoff(handoffPath, lineageBeforeNew, srcCtx, zh);

  const modelAttempts = [];
  if (detectedModel) modelAttempts.push(detectedModel);
  if (detectedModel !== 'pro') modelAttempts.push('pro');
  modelAttempts.push(null);

  let created = null;
  let usedModel = '';
  let lastErr = null;

  for (const m of modelAttempts) {
    const payload = m ? { ...basePayload, model: m } : { ...basePayload };
    try {
      const resp = await callConversationService(lsAddr, csrf, 'CreateConversation', payload);
      created = resp?.conversation || resp;
      usedModel = m || '(server-default)';
      break;
    } catch (e) {
      lastErr = e;
    }
  }

  if (!created || !created.id) {
    console.error(`CreateConversation failed: ${lastErr?.message || 'unknown error'}`);
    process.exit(1);
  }

  const transferAnn = {};
  if (sourceAnnotations.pinned) transferAnn.pinned = true;
  if (sourceAnnotations.starred) transferAnn.starred = true;
  if (sourceAnnotations.conversationGroupId) {
    transferAnn.conversationGroupId = sourceAnnotations.conversationGroupId;
  }
  if (Array.isArray(sourceAnnotations.tags) && sourceAnnotations.tags.length > 0) {
    transferAnn.tags = [...new Set([...sourceAnnotations.tags, 'context-guard-handoff'])];
  }
  if (Object.keys(transferAnn).length > 0) {
    try {
      await callConversationService(lsAddr, csrf, 'UpdateConversation', {
        conversationId: created.id,
        annotations: transferAnn,
      });
    } catch (e) {
      console.error(`Warning: failed to transfer annotations (${e.message})`);
    }
  }

  // Persist lineage chain, hard-seal, and pendingArchive queue.
  // archive-pending.mjs runs inside the new conversation's first turn so it never self-cancels
  // and never gets killed by Windows Job Object subprocess cleanup.
  const nowIso = new Date().toISOString();
  const updatedSessions = [
    ...lineageBeforeNew,
    {
      id: created.id,
      title: nextTitle,
      archived: false,
      createdAt: nowIso,
      fromHandoff: handoffPath,
    },
  ];

  index.chains[rootId] = {
    rootId,
    baseTitle: existingChain.baseTitle || stripRelayPrefix(sourceTitle, zh),
    createdAt: existingChain.createdAt || nowIso,
    updatedAt: nowIso,
    sessions: updatedSessions,
  };
  for (const s of updatedSessions) {
    index.sessionToRoot[s.id] = rootId;
  }

  if (shouldSeal && sourceId) {
    const sealRecord = {
      successorId: created.id,
      successorTitle: nextTitle,
      rootId,
      handoffPath,
      sealedAt: nowIso,
      reason,
      archived: false,
    };
    index.sealed[sourceId] = sealRecord;
    updateSourceScratchSeal(handoffPath, sourceId, sealRecord);
  }

  if (shouldArchive && sourceId) {
    index.pendingArchive = [...new Set([...index.pendingArchive, sourceId])];
  }

  saveIndex(index);

  const result = {
    ok: true,
    conversationId: created.id,
    title: nextTitle,
    model: usedModel,
    projectId: projectId || null,
    rootId,
    chainLength: updatedSessions.length,
    archiveQueued: Boolean(shouldArchive && sourceId),
    sourceSealed: Boolean(shouldSeal && sourceId),
    lastAnswerCarriedOver: Boolean(srcCtx.lastAssistantAnswer),
    lastTurnFile: lastTurnFile || null,
    handoffPath,
    markdownLink: `[${escapeMdLinkText(nextTitle)}](conversation://${created.id})`,
  };
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});

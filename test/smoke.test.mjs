import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const HOOK_PATH = path.join(ROOT, 'hooks', 'context-guard.mjs');
const CREATE_SCRIPT = path.join(ROOT, 'scripts', 'create-handoff-session.mjs');
const ARCHIVE_SCRIPT = path.join(ROOT, 'scripts', 'archive-pending.mjs');
const EVAL_SCRIPT = path.join(ROOT, 'scripts', 'evaluate-impact.mjs');

function makeTempEnv() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-test-'));
  const dataDir = path.join(tmpRoot, 'data');
  const brainDir = path.join(tmpRoot, 'brain');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  return {
    tmpRoot,
    dataDir,
    brainDir,
    env: {
      ...process.env,
      CONTEXT_GUARD_DATA_DIR: dataDir,
      CONTEXT_GUARD_BRAIN_DIR: brainDir,
      ANTIGRAVITY_LS_ADDRESS: '',
      ANTIGRAVITY_CSRF_TOKEN: '',
    },
    cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true }),
  };
}

function writeTranscript(brainDir, convId, entries) {
  const convDir = path.join(brainDir, convId);
  const logDir = path.join(convDir, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const tp = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(tp, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return { convDir, transcriptPath: tp };
}

function runHook(payload, env) {
  const out = execFileSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    env,
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

test('PreInvocation warning banner, imminent handoff banner, and Stop takeover (EN)', () => {
  const ctx = makeTempEnv();
  try {
    const convId = 'conv-en-1';
    const { convDir, transcriptPath } = writeTranscript(ctx.brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: 'Build feature' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:10Z', model: 'gemini-4-neon-xhigh', input_tokens: 10000, cache_read_tokens: 285000, output_tokens: 500 },
    ]);

    // 295K triggers warning banner once
    const r1 = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.equal(r1.injectSteps?.length, 1);
    assert.match(r1.injectSteps[0].systemMessage.metadata.user_markdown, /Context getting long/);

    // Second PreInvocation at same level is deduplicated (noop)
    const r2 = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.deepEqual(r2, {});

    // Cross 350K -> imminent banner + Stop takeover
    writeTranscript(ctx.brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: 'Build feature' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:10Z', model: 'gemini-4-neon-xhigh', input_tokens: 15000, cache_read_tokens: 345000, output_tokens: 500 },
    ]);

    const r3 = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.match(r3.injectSteps[0].systemMessage.metadata.user_markdown, /Context limit reached/);

    const stopRes = runHook(
      { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, fullyIdle: true, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.equal(stopRes.decision, 'continue');
    assert.match(stopRes.reason, /\[CONTEXT_GUARD_HANDOFF\]/);
    assert.match(stopRes.reason, /create-handoff-session\.mjs/);
  } finally {
    ctx.cleanup();
  }
});

test('Sealed conversation blocks new prompts and escapes brackets in successor link', () => {
  const ctx = makeTempEnv();
  try {
    const convId = 'conv-sealed-1';
    const { convDir, transcriptPath } = writeTranscript(ctx.brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: 'Hello' },
    ]);
    const handoffPath = path.join(convDir, 'HANDOFF.md');
    fs.writeFileSync(handoffPath, '# Summary\n', 'utf8');

    fs.writeFileSync(
      path.join(ctx.dataDir, 'handoff_index.json'),
      JSON.stringify({
        version: 1,
        chains: {},
        sessionToRoot: {},
        pendingArchive: [],
        sealed: {
          [convId]: {
            successorId: 'conv-next-2',
            successorTitle: '[Part 2] Refactor Auth',
            handoffPath,
          },
        },
      }),
      'utf8',
    );

    const res = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath, lastUserInput: 'keep going' },
      ctx.env,
    );
    assert.equal(res.terminationBehavior, 'terminate');
    assert.match(res.injectSteps[0].systemMessage.metadata.user_markdown, /\\\[Part 2\\\] Refactor Auth/);
  } finally {
    ctx.cleanup();
  }
});

test('create-handoff-session --dry-run supports EN and ZH titles and escapes brackets', () => {
  const ctx = makeTempEnv();
  try {
    const convId = 'conv-dry-1';
    const { convDir } = writeTranscript(ctx.brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: '<USER_REQUEST>\nCheck bugs\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:10Z', model: 'gemini-4-neon-xhigh', content: 'All fixed!' },
    ]);
    const handoffPath = path.join(convDir, 'HANDOFF.md');
    fs.writeFileSync(handoffPath, '# Summary\n', 'utf8');

    const enOut = JSON.parse(
      execFileSync(
        process.execPath,
        [CREATE_SCRIPT, '--handoff', handoffPath, '--source', convId, '--sourceTitle', 'Refactor API', '--dry-run'],
        { env: ctx.env, encoding: 'utf8' },
      ),
    );
    assert.equal(enOut.payload.title, '[Part 2] Refactor API');
    assert.equal(enOut.markdownLinkPreview, '[\\[Part 2\\] Refactor API](conversation://<newId>)');
    assert.equal(enOut.detectedModel, 'gemini-4-neon-xhigh');
    assert.equal(enOut.capturedLastAnswerChars, 'All fixed!'.length);

    const zhOut = JSON.parse(
      execFileSync(
        process.execPath,
        [CREATE_SCRIPT, '--handoff', handoffPath, '--source', convId, '--sourceTitle', '[Part 2] Refactor API', '--lang', 'zh', '--dry-run'],
        { env: ctx.env, encoding: 'utf8' },
      ),
    );
    assert.equal(zhOut.payload.title, '[续3] Refactor API');
    assert.match(zhOut.historyLine, /^历史对话：/);
  } finally {
    ctx.cleanup();
  }
});

test('archive-pending handles empty queue cleanly and evaluate-impact saves baseline', () => {
  const ctx = makeTempEnv();
  try {
    const archiveOut = JSON.parse(
      execFileSync(process.execPath, [ARCHIVE_SCRIPT], { env: ctx.env, encoding: 'utf8' }),
    );
    assert.deepEqual(archiveOut, { ok: true, archived: [], remaining: 0 });

    writeTranscript(ctx.brainDir, 'conv-eval-1', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: 'test' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:05Z', input_tokens: 5000, cache_read_tokens: 100000, output_tokens: 200, tool_calls: [{ name: 'run_command', args: {} }] },
      { step_index: 2, type: 'GENERIC', exit_code: 0, content: 'Command exited with code 0.\nok' },
    ]);

    const evalOut = JSON.parse(
      execFileSync(process.execPath, [EVAL_SCRIPT, '--save-baseline', '--json'], { env: ctx.env, encoding: 'utf8' }),
    );
    assert.equal(evalOut.summary.sessionCount, 1);
    assert.equal(evalOut.summary.totalRunCommands, 1);
    assert.equal(evalOut.summary.truncationRatePct, 0);
    assert.ok(fs.existsSync(path.join(ctx.dataDir, 'baseline.json')));
  } finally {
    ctx.cleanup();
  }
});

test('loadConfig tolerates UTF-8 BOM in user override config.json', () => {
  const ctx = makeTempEnv();
  try {
    fs.writeFileSync(
      path.join(ctx.dataDir, 'config.json'),
      '\uFEFF' + JSON.stringify({ language: 'zh', tokenWarning: 200000, tokenHandoff: 250000 }),
      'utf8',
    );
    const convId = 'conv-bom-1';
    const { convDir, transcriptPath } = writeTranscript(ctx.brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: 'hi' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:05Z', input_tokens: 10000, cache_read_tokens: 210000 },
    ]);
    const res = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.match(res.injectSteps[0].systemMessage.metadata.user_markdown, /上下文偏长/);
  } finally {
    ctx.cleanup();
  }
});

test('SessionStart SYSTEM_MESSAGE before USER_INPUT is NOT misclassified as subagent, while true subagents remain ignored', () => {
  const ctx = makeTempEnv();
  try {
    // Main conversation with SessionStart SYSTEM_MESSAGE at step 0 followed by USER_INPUT
    const mainId = 'conv-sessionstart-1';
    const { convDir: mainDir, transcriptPath: mainTp } = writeTranscript(ctx.brainDir, mainId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: '2026-01-01T00:00:00Z', content: 'Workspace ready' },
      { step_index: 1, type: 'USER_INPUT', created_at: '2026-01-01T00:00:01Z', content: 'Implement feature' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:10Z', input_tokens: 10000, cache_read_tokens: 285000, output_tokens: 300 },
    ]);

    const mainRes = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: mainId, artifactDirectoryPath: mainDir, transcriptPath: mainTp },
      ctx.env,
    );
    assert.equal(mainRes.injectSteps?.length, 1);
    assert.match(mainRes.injectSteps[0].systemMessage.metadata.user_markdown, /Context getting long/);

    // Subagent transcript whose SYSTEM_MESSAGE happens to mention the literal string "USER_INPUT"
    const subId = 'conv-subagent-1';
    const { convDir: subDir, transcriptPath: subTp } = writeTranscript(ctx.brainDir, subId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: '2026-01-01T00:00:00Z', content: 'Audit code referencing "USER_INPUT" token' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:10Z', input_tokens: 10000, cache_read_tokens: 390000, output_tokens: 300 },
    ]);

    const subRes = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: subId, artifactDirectoryPath: subDir, transcriptPath: subTp },
      ctx.env,
    );
    assert.deepEqual(subRes, {});

    // evaluate-impact counts the SessionStart main session and ignores the subagent
    const evalOut = JSON.parse(
      execFileSync(process.execPath, [EVAL_SCRIPT, '--save-baseline', '--json'], { env: ctx.env, encoding: 'utf8' }),
    );
    assert.equal(evalOut.summary.sessionCount, 1);
  } finally {
    ctx.cleanup();
  }
});

test('Continuation Turn 1 injects resolved archive-pending.mjs path once and skips unrelated conversations', () => {
  const ctx = makeTempEnv();
  try {
    const srcId = 'conv-src-1';
    const contId = 'conv-cont-2';
    const otherId = 'conv-other-9';
    const contDir = path.join(ctx.brainDir, contId);
    const otherDir = path.join(ctx.brainDir, otherId);
    fs.mkdirSync(contDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });

    fs.writeFileSync(
      path.join(ctx.dataDir, 'handoff_index.json'),
      JSON.stringify({
        version: 1,
        chains: {
          [srcId]: {
            rootId: srcId,
            sessions: [{ id: srcId }, { id: contId }],
          },
        },
        sessionToRoot: {
          [srcId]: srcId,
          [contId]: srcId,
        },
        sealed: {},
        pendingArchive: [srcId],
      }),
      'utf8',
    );

    // Unrelated conversation must NOT receive the archive hint
    const otherRes = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: otherId, artifactDirectoryPath: otherDir, lastUserInput: 'Fix typo' },
      ctx.env,
    );
    assert.deepEqual(otherRes, {});

    // Continuation Turn 1 receives exact resolved archive-pending.mjs path even before transcript exists
    const contRes1 = runHook(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: contId,
        artifactDirectoryPath: contDir,
        lastUserInput: 'Continue from previous conversation: [Task](conversation://conv-src-1)\nContext summary: /tmp/HANDOFF.md',
      },
      ctx.env,
    );
    assert.equal(contRes1.injectSteps?.length, 1);
    const hint = contRes1.injectSteps[0].systemMessage.systemMessage;
    assert.match(hint, /\[CONTEXT_GUARD_ARCHIVE\]/);
    assert.ok(hint.includes(ARCHIVE_SCRIPT));

    // Deduplicated on subsequent turns in the same continuation conversation
    const contRes2 = runHook(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: contId,
        artifactDirectoryPath: contDir,
        lastUserInput: 'Next step',
      },
      ctx.env,
    );
    assert.deepEqual(contRes2, {});
  } finally {
    ctx.cleanup();
  }
});

test('Mid-turn soft brake fires once per bucket, escalates at 430K, and re-reminds on +30K wakeup', () => {
  const ctx = makeTempEnv();
  try {
    const convId = 'conv-brake-1';
    const { convDir, transcriptPath } = writeTranscript(ctx.brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: 'Long autonomous task' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:10Z', input_tokens: 10000, cache_read_tokens: 350000 },
    ]);

    // Non-multiple of midTurnCheckInterval (4) is fast noop
    const rSkip = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 2, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.deepEqual(rSkip, {});

    // invocationNum === 4 crosses 350K -> fires soft brake + UI banner once
    const r4 = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 4, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.match(r4.injectSteps[0].systemMessage.systemMessage, /Context Guard Soft Brake/);
    assert.match(r4.injectSteps[0].systemMessage.metadata.user_markdown, /Context limit reached/);

    // invocationNum === 8 in same bucket -> deduplicated noop
    const r8 = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 8, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.deepEqual(r8, {});

    // Background-task wakeup (invocationNum === 0) after +35K growth -> quiet model-only reminder
    writeTranscript(ctx.brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: 'Long autonomous task' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:10Z', input_tokens: 15000, cache_read_tokens: 380000 },
    ]);
    const rWake = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.match(rWake.injectSteps[0].systemMessage.systemMessage, /Context Guard Soft Brake/);
    assert.equal(rWake.injectSteps[0].systemMessage.metadata, undefined);

    // Mid-turn escalation past 430K at invocationNum === 12 -> urgent wrap-up brake
    writeTranscript(ctx.brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: 'Long autonomous task' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:10Z', input_tokens: 20000, cache_read_tokens: 420000 },
    ]);
    const r12 = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 12, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.match(r12.injectSteps[0].systemMessage.systemMessage, /Context Guard Urgent Wrap-up/);
    assert.match(r12.injectSteps[0].systemMessage.metadata.user_markdown, /Context limit reached/);
  } finally {
    ctx.cleanup();
  }
});

test('softBrakeEnabled=false disables mid-turn injection and keeps imminent banner zero-token for model', () => {
  const ctx = makeTempEnv();
  try {
    fs.writeFileSync(
      path.join(ctx.dataDir, 'config.json'),
      JSON.stringify({ softBrakeEnabled: false }),
      'utf8',
    );
    const convId = 'conv-nobrake-1';
    const { convDir, transcriptPath } = writeTranscript(ctx.brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: 'Task' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:10Z', input_tokens: 10000, cache_read_tokens: 350000 },
    ]);

    const rMid = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 4, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.deepEqual(rMid, {});

    const r0 = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, artifactDirectoryPath: convDir, transcriptPath },
      ctx.env,
    );
    assert.equal(r0.injectSteps[0].systemMessage.systemMessage, '');
    assert.match(r0.injectSteps[0].systemMessage.metadata.user_markdown, /Context limit reached/);
  } finally {
    ctx.cleanup();
  }
});

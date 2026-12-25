import fs from 'node:fs';
import path from 'node:path';
import {
  getBaselinePath,
  getBrainDirs,
  loadIndex,
  writeJsonAtomic,
} from './lib/store.mjs';

const HEAVY_TASK_MIN_STEPS = 40;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i;
const OPT_OUT_RE = /(skip handoff|no handoff|跳过交接|不用交接|不要交接|不要换会话)/i;
const UNSEAL_RE = /(unseal|unlock conversation|强制继续旧会话|解锁旧会话)/i;

function parseArgs(argv) {
  const args = {
    cutoff: '',
    json: false,
    saveBaseline: false,
    exclude: new Set(),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--save-baseline') {
      args.saveBaseline = true;
    } else if (a === '--json') {
      args.json = true;
    } else if (a === '--cutoff' && i + 1 < argv.length) {
      args.cutoff = argv[++i];
    } else if (a === '--exclude' && i + 1 < argv.length) {
      for (const id of argv[++i].split(',')) {
        if (id.trim()) args.exclude.add(id.trim());
      }
    }
  }
  return args;
}

function unwrapArgString(val) {
  if (typeof val !== 'string') return '';
  const t = val.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      const p = JSON.parse(t);
      if (typeof p === 'string') return p;
    } catch {
      return t.slice(1, -1);
    }
  }
  return t;
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx];
}

function mean(arr) {
  if (!arr.length) return 0;
  return arr.reduce((s, v) => s + v, 0) / arr.length;
}

function round(n, digits = 1) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function analyzeSessionDisk(brainDir, convId) {
  const fullPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const compactPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const logPath = fs.existsSync(fullPath) ? fullPath : fs.existsSync(compactPath) ? compactPath : null;
  if (!logPath) return null;

  let text;
  try {
    text = fs.readFileSync(logPath, 'utf8');
  } catch {
    return null;
  }

  if (!text || !text.trim()) return null;
  if (!text.includes('"USER_INPUT"')) return null; // skip subagent/worker conversations

  const lines = text.split('\n');
  let firstObj = null;
  let hasUserInput = false;
  const stepMap = new Map();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length < 2) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!firstObj) {
      firstObj = obj;
    }
    if (obj.type === 'USER_INPUT') {
      hasUserInput = true;
    }
    const key = typeof obj.step_index === 'number' ? obj.step_index : `line_${i}`;
    stepMap.set(key, obj);
  }

  if (!firstObj || !hasUserInput) return null;

  const steps = [...stepMap.entries()]
    .sort((a, b) => {
      const na = typeof a[0] === 'number' ? a[0] : Number.MAX_SAFE_INTEGER;
      const nb = typeof b[0] === 'number' ? b[0] : Number.MAX_SAFE_INTEGER;
      return na - nb;
    })
    .map(([, v]) => v);

  const createdAt = firstObj.created_at || null;
  const lastStep = steps[steps.length - 1];
  const updatedAt = lastStep?.created_at || createdAt;

  let userTurns = 0;
  let plannerSteps = 0;
  let checkpoints = 0;
  let runCommands = 0;
  let truncatedCmds = 0;
  let cmdErrors = 0;
  let readOutputTxt = 0;
  let totalImages = 0;
  let edits = 0;
  let sumInputTokens = 0;
  let sumCacheReadTokens = 0;
  let sumOutputTokens = 0;
  let peakActiveTokens = 0;
  let heavySteps350k = 0;
  let optOutCount = 0;
  let unsealCount = 0;

  const activeTokenSamples = [];
  const stepLatencySecs = [];
  const allReadPaths = new Set();
  const first5NonHandoffReadPaths = new Set();

  let prevPlannerTs = null;
  let plannerIdx = 0;

  for (const s of steps) {
    if (s.type === 'USER_INPUT') {
      userTurns++;
      prevPlannerTs = null;
      if (Array.isArray(s.media)) totalImages += s.media.length;
      const txt = String(s.content || '');
      if (OPT_OUT_RE.test(txt)) optOutCount++;
      if (UNSEAL_RE.test(txt)) unsealCount++;
    } else if (s.type === 'CHECKPOINT') {
      checkpoints++;
    } else if (s.type === 'PLANNER_RESPONSE') {
      plannerSteps++;
      plannerIdx++;
      const inTok = Number(s.input_tokens || 0);
      const cacheTok = Number(s.cache_read_tokens || 0);
      const outTok = Number(s.output_tokens || 0);
      const active = inTok + cacheTok;

      sumInputTokens += inTok;
      sumCacheReadTokens += cacheTok;
      sumOutputTokens += outTok;
      if (active > 0) {
        activeTokenSamples.push(active);
        if (active > peakActiveTokens) peakActiveTokens = active;
        if (active >= 350000) heavySteps350k++;
      }

      if (s.created_at) {
        const ts = Date.parse(s.created_at);
        if (Number.isFinite(ts)) {
          if (prevPlannerTs !== null) {
            const dt = (ts - prevPlannerTs) / 1000;
            if (dt > 0 && dt <= 300) stepLatencySecs.push(dt);
          }
          prevPlannerTs = ts;
        }
      }

      for (const tc of s.tool_calls || []) {
        if (tc.name === 'run_command') {
          runCommands++;
        } else if (tc.name === 'edit_file' || tc.name === 'write_file') {
          edits++;
        } else if (tc.name === 'read_file') {
          const p = unwrapArgString(tc.args?.Path || tc.args?.path || '');
          if (p) {
            const norm = p.replace(/\\/g, '/').toLowerCase();
            if (norm.includes('output.txt')) {
              readOutputTxt++;
            } else if (IMAGE_EXT_RE.test(norm)) {
              totalImages++;
            } else {
              allReadPaths.add(norm);
              if (plannerIdx <= 5 && !norm.endsWith('/handoff.md')) {
                first5NonHandoffReadPaths.add(norm);
              }
            }
          }
        }
      }
    } else if (s.type === 'GENERIC') {
      const content = String(s.content || '');
      const isCmdOutput =
        typeof s.exit_code === 'number' || content.includes('Command exited with code');
      if (isCmdOutput) {
        if (content.includes('truncated due to being too long')) {
          truncatedCmds++;
        }
        if (typeof s.exit_code === 'number' && s.exit_code !== 0) {
          cmdErrors++;
        }
      }
    }
  }

  return {
    id: convId,
    createdAt,
    updatedAt,
    userTurns,
    plannerSteps,
    checkpoints,
    runCommands,
    truncatedCmds,
    cmdErrors,
    readOutputTxt,
    totalImages,
    edits,
    sumInputTokens,
    sumCacheReadTokens,
    sumOutputTokens,
    peakActiveTokens,
    heavySteps350k,
    optOutCount,
    unsealCount,
    activeTokenSamples,
    stepLatencySecs,
    allReadPaths: [...allReadPaths],
    first5NonHandoffReadPaths: [...first5NonHandoffReadPaths],
  };
}

function aggregateCohort(sessions, handoffIndex) {
  // Merge sessions belonging to the same handoff chain into one logical task
  const taskGroups = new Map();

  for (const s of sessions) {
    const rootId = handoffIndex.sessionToRoot[s.id] || s.id;
    if (!taskGroups.has(rootId)) taskGroups.set(rootId, []);
    taskGroups.get(rootId).push(s);
  }

  const allActiveTokens = [];
  const allLatencies = [];
  let totalRunCommands = 0;
  let totalTruncatedCmds = 0;
  let totalCmdErrors = 0;
  let totalReadOutputTxt = 0;
  let totalCheckpoints = 0;
  let totalHeavySteps350k = 0;
  let totalPlannerSteps = 0;
  let totalImages = 0;
  let totalOptOuts = 0;
  let totalUnseals = 0;

  const heavyTasks = [];
  const coldStartStats = [];

  for (const [rootId, group] of taskGroups.entries()) {
    group.sort((a, b) => Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0));

    let tSteps = 0;
    let tEdits = 0;
    let tCheckpoints = 0;
    let tPeak = 0;
    let tInput = 0;
    let tCache = 0;
    let tOutput = 0;
    let tImages = 0;

    for (let i = 0; i < group.length; i++) {
      const s = group[i];
      allActiveTokens.push(...s.activeTokenSamples);
      allLatencies.push(...s.stepLatencySecs);
      totalRunCommands += s.runCommands;
      totalTruncatedCmds += s.truncatedCmds;
      totalCmdErrors += s.cmdErrors;
      totalReadOutputTxt += s.readOutputTxt;
      totalCheckpoints += s.checkpoints;
      totalHeavySteps350k += s.heavySteps350k;
      totalPlannerSteps += s.plannerSteps;
      totalImages += s.totalImages;
      totalOptOuts += s.optOutCount;
      totalUnseals += s.unsealCount;

      tSteps += s.plannerSteps;
      tEdits += s.edits;
      tCheckpoints += s.checkpoints;
      tPeak = Math.max(tPeak, s.peakActiveTokens);
      tInput += s.sumInputTokens;
      tCache += s.sumCacheReadTokens;
      tOutput += s.sumOutputTokens;
      tImages += s.totalImages;

      if (i > 0) {
        const prevReads = new Set();
        for (let j = 0; j < i; j++) {
          for (const p of group[j].allReadPaths) prevReads.add(p);
        }
        let overlap = 0;
        for (const p of s.first5NonHandoffReadPaths) {
          if (prevReads.has(p)) overlap++;
        }
        coldStartStats.push({
          id: s.id,
          first5Reads: s.first5NonHandoffReadPaths.length,
          rereadOverlap: overlap,
        });
      }
    }

    if (tSteps >= HEAVY_TASK_MIN_STEPS) {
      heavyTasks.push({
        rootId,
        chainLength: group.length,
        steps: tSteps,
        edits: tEdits,
        checkpoints: tCheckpoints,
        peakTokens: tPeak,
        avgTokensPerStep: Math.round((tInput + tCache) / Math.max(1, tSteps)),
        uncachedTokensPerEdit: Math.round((tInput + tOutput) / Math.max(1, tEdits)),
        images: tImages,
      });
    }
  }

  return {
    sessionCount: sessions.length,
    logicalTaskCount: taskGroups.size,
    heavyTaskCount: heavyTasks.length,
    totalPlannerSteps,
    totalRunCommands,
    totalTruncatedCmds,
    truncationRatePct: totalRunCommands ? round((totalTruncatedCmds / totalRunCommands) * 100, 2) : 0,
    totalCmdErrors,
    cmdErrorRatePct: totalRunCommands ? round((totalCmdErrors / totalRunCommands) * 100, 2) : 0,
    totalReadOutputTxt,
    totalCheckpoints,
    checkpointsPerHeavyTask: heavyTasks.length
      ? round(heavyTasks.reduce((s, t) => s + t.checkpoints, 0) / heavyTasks.length, 2)
      : 0,
    avgActiveTokens: Math.round(mean(allActiveTokens)),
    p90ActiveTokens: Math.round(percentile(allActiveTokens, 90)),
    heavyStepShare350kPct: totalPlannerSteps
      ? round((totalHeavySteps350k / totalPlannerSteps) * 100, 1)
      : 0,
    medianStepLatencySec: round(percentile(allLatencies, 50), 1),
    p90StepLatencySec: round(percentile(allLatencies, 90), 1),
    heavyTaskAvgTokensPerStep: heavyTasks.length
      ? Math.round(mean(heavyTasks.map((t) => t.avgTokensPerStep)))
      : 0,
    heavyTaskAvgPeakTokens: heavyTasks.length
      ? Math.round(mean(heavyTasks.map((t) => t.peakTokens)))
      : 0,
    totalImages,
    continuationCount: coldStartStats.length,
    avgColdStartFirst5Reads: coldStartStats.length
      ? round(mean(coldStartStats.map((c) => c.first5Reads)), 1)
      : 0,
    avgColdStartRereadOverlap: coldStartStats.length
      ? round(mean(coldStartStats.map((c) => c.rereadOverlap)), 1)
      : 0,
    totalOptOuts,
    totalUnseals,
    heavyTasks,
  };
}

function scanAllDiskSessions(excludeIds) {
  const seen = new Set();
  const results = [];
  for (const brainDir of getBrainDirs()) {
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === 'tempmediaStorage') continue;
      if (excludeIds.has(e.name) || seen.has(e.name)) continue;
      seen.add(e.name);
      const stats = analyzeSessionDisk(brainDir, e.name);
      if (stats && stats.createdAt && stats.plannerSteps > 0) {
        results.push(stats);
      }
    }
  }
  return results;
}

function fmtK(n) {
  return `${Math.round((n || 0) / 1000)}K`;
}

function delta(after, before, unit = '', lowerIsBetter = true) {
  if (before === 0 && after === 0) return '0';
  const diff = round(after - before, 2);
  const sign = diff > 0 ? '+' : '';
  const good = lowerIsBetter ? diff < 0 : diff > 0;
  const tag = diff === 0 ? '' : good ? ' ✅' : ' ⚠️';
  return `${sign}${diff}${unit}${tag}`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const baselinePath = getBaselinePath();
  const handoffIndex = loadIndex();

  if (args.saveBaseline) {
    const cutoffIso = args.cutoff || new Date().toISOString();
    const cutoffMs = Date.parse(cutoffIso);
    const all = scanAllDiskSessions(args.exclude);
    const beforeSessions = all.filter((s) => Date.parse(s.createdAt) < cutoffMs);
    const baseline = {
      capturedAt: new Date().toISOString(),
      cutoffIso,
      heavyTaskMinSteps: HEAVY_TASK_MIN_STEPS,
      summary: aggregateCohort(beforeSessions, { chains: {}, sealed: {}, sessionToRoot: {} }),
    };
    writeJsonAtomic(baselinePath, baseline);
    if (args.json) {
      console.log(JSON.stringify(baseline, null, 2));
    } else {
      const b = baseline.summary;
      console.log(`Saved pre-ContextGuard baseline to ${baselinePath}`);
      console.log(`Cutoff: ${cutoffIso}`);
      console.log(`Sessions: ${b.sessionCount} (Heavy tasks >=${HEAVY_TASK_MIN_STEPS} steps: ${b.heavyTaskCount})`);
      console.log(
        `Command truncation: ${b.totalTruncatedCmds}/${b.totalRunCommands} (${b.truncationRatePct}%), cmd errors: ${b.cmdErrorRatePct}%, read output.txt: ${b.totalReadOutputTxt}`,
      );
      console.log(
        `Context tokens: avg ${fmtK(b.avgActiveTokens)}, P90 ${fmtK(b.p90ActiveTokens)}, >=350K step share: ${b.heavyStepShare350kPct}%`,
      );
      console.log(`Compactions: ${b.totalCheckpoints} total (${b.checkpointsPerHeavyTask} per heavy task)`);
      console.log(`Step latency: median ${b.medianStepLatencySec}s, P90 ${b.p90StepLatencySec}s`);
    }
    return;
  }

  let baseline;
  let hasSavedBaseline = fs.existsSync(baselinePath);
  if (hasSavedBaseline) {
    baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  } else {
    const cutoffIso = args.cutoff || new Date().toISOString();
    const cutoffMs = Date.parse(cutoffIso);
    const all = scanAllDiskSessions(args.exclude);
    const beforeSessions = all.filter((s) => Date.parse(s.createdAt) < cutoffMs);
    baseline = {
      capturedAt: '(computed on the fly)',
      cutoffIso,
      summary: aggregateCohort(beforeSessions, { chains: {}, sealed: {}, sessionToRoot: {} }),
    };
  }

  const effectiveCutoffMs = Date.parse(baseline.cutoffIso);
  const all = scanAllDiskSessions(args.exclude);
  const afterSessions = all.filter((s) => Date.parse(s.createdAt) >= effectiveCutoffMs);
  const after = aggregateCohort(afterSessions, handoffIndex);
  const before = baseline.summary;

  if (args.json) {
    console.log(JSON.stringify({ cutoffIso: baseline.cutoffIso, before, after }, null, 2));
    return;
  }

  console.log(`# Context Guard — Before vs After Impact Report`);
  console.log(`- Cutoff timestamp: ${baseline.cutoffIso}`);
  console.log(
    `- Before: ${before.sessionCount} sessions / ${before.logicalTaskCount} tasks (${before.heavyTaskCount} heavy tasks >=${HEAVY_TASK_MIN_STEPS} steps)`,
  );
  console.log(
    `- After: ${after.sessionCount} sessions -> merged into **${after.logicalTaskCount} logical tasks** (${after.heavyTaskCount} heavy tasks, ${after.continuationCount} handoffs)\n`,
  );

  if (!hasSavedBaseline) {
    console.log(
      `> Tip: No saved baseline found yet. Run \`node scripts/evaluate-impact.mjs --save-baseline\` right after installing to snapshot your pre-install metrics.\n`,
    );
  }

  if (after.sessionCount === 0) {
    console.log('> No post-cutoff sessions recorded yet. Use Antigravity normally for 3–7 days and re-run.');
    console.log('\n## Baseline Snapshot (Before)');
    console.log('| Metric | Before |');
    console.log('|---|---:|');
    console.log(
      `| Command truncation rate | ${before.truncationRatePct}% (${before.totalTruncatedCmds}/${before.totalRunCommands}) |`,
    );
    console.log(
      `| Command error rate (exit_code != 0) | ${before.cmdErrorRatePct}% (${before.totalCmdErrors}/${before.totalRunCommands}) |`,
    );
    console.log(`| Reads of truncated output.txt | ${before.totalReadOutputTxt} |`);
    console.log(`| Avg / P90 active context tokens | ${fmtK(before.avgActiveTokens)} / ${fmtK(before.p90ActiveTokens)} |`);
    console.log(`| Steps >=350K tokens | ${before.heavyStepShare350kPct}% |`);
    console.log(
      `| Heavy-task avg tokens/step (peak) | ${fmtK(before.heavyTaskAvgTokensPerStep)} (${fmtK(before.heavyTaskAvgPeakTokens)}) |`,
    );
    console.log(
      `| Auto-compactions per heavy task | ${before.checkpointsPerHeavyTask} (${before.totalCheckpoints} total) |`,
    );
    console.log(`| Step latency (median / P90) | ${before.medianStepLatencySec}s / ${before.p90StepLatencySec}s |`);
    return;
  }

  console.log('| Metric | Before | After (merged by task) | Delta |');
  console.log('|---|---:|---:|---|');
  console.log(
    `| Command truncation rate | ${before.truncationRatePct}% | ${after.truncationRatePct}% | ${delta(after.truncationRatePct, before.truncationRatePct, '%', true)} |`,
  );
  console.log(
    `| Command error rate | ${before.cmdErrorRatePct}% | ${after.cmdErrorRatePct}% | ${delta(after.cmdErrorRatePct, before.cmdErrorRatePct, '%', true)} |`,
  );
  console.log(
    `| Reads of output.txt | ${before.totalReadOutputTxt} | ${after.totalReadOutputTxt} | ${delta(after.totalReadOutputTxt, before.totalReadOutputTxt, '', true)} |`,
  );
  console.log(
    `| Avg active context | ${fmtK(before.avgActiveTokens)} | ${fmtK(after.avgActiveTokens)} | ${delta(round(after.avgActiveTokens / 1000), round(before.avgActiveTokens / 1000), 'K', true)} |`,
  );
  console.log(
    `| P90 active context | ${fmtK(before.p90ActiveTokens)} | ${fmtK(after.p90ActiveTokens)} | ${delta(round(after.p90ActiveTokens / 1000), round(before.p90ActiveTokens / 1000), 'K', true)} |`,
  );
  console.log(
    `| Steps >=350K tokens | ${before.heavyStepShare350kPct}% | ${after.heavyStepShare350kPct}% | ${delta(after.heavyStepShare350kPct, before.heavyStepShare350kPct, '%', true)} |`,
  );
  console.log(
    `| Heavy-task avg tokens/step | ${fmtK(before.heavyTaskAvgTokensPerStep)} | ${fmtK(after.heavyTaskAvgTokensPerStep)} | ${delta(round(after.heavyTaskAvgTokensPerStep / 1000), round(before.heavyTaskAvgTokensPerStep / 1000), 'K', true)} |`,
  );
  console.log(
    `| Auto-compactions / heavy task | ${before.checkpointsPerHeavyTask} | ${after.checkpointsPerHeavyTask} | ${delta(after.checkpointsPerHeavyTask, before.checkpointsPerHeavyTask, '', true)} |`,
  );
  console.log(
    `| Median step latency | ${before.medianStepLatencySec}s | ${after.medianStepLatencySec}s | ${delta(after.medianStepLatencySec, before.medianStepLatencySec, 's', true)} |`,
  );

  console.log('\n## Handoff Quality & Friction (After)');
  console.log(`- Total continuation handoffs: ${after.continuationCount}`);
  console.log(
    `- Cold-start reread tax (first 5 non-HANDOFF file reads / overlap with previous leg): ${after.avgColdStartFirst5Reads} files / ${after.avgColdStartRereadOverlap} reread`,
  );
  console.log(`- Manual overrides: ${after.totalOptOuts} opt-outs, ${after.totalUnseals} unseals`);
}

main();

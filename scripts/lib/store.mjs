import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const DEFAULT_CONFIG = {
  enabled: true,
  language: 'en',
  tokenWarning: 280000,
  tokenHandoff: 350000,
  tokenEscalation: 430000,
  imageWarning: 30,
  imageHandoff: 45,
  maxCheckpoints: 1,
  midTurnCheckInterval: 4,
  softBrakeEnabled: true,
  autoCreateContinuation: true,
  archiveSourceOnHandoff: true,
  sealSourceOnHandoff: true,
  optOutKeywords: [],
  unsealKeywords: [],
};

export function getDataDir() {
  if (process.env.CONTEXT_GUARD_DATA_DIR && process.env.CONTEXT_GUARD_DATA_DIR.trim()) {
    return path.resolve(process.env.CONTEXT_GUARD_DATA_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'context-guard-data');
}

export function getIndexPath() {
  return path.join(getDataDir(), 'handoff_index.json');
}

export function getLastRunPath() {
  return path.join(getDataDir(), 'last_run.json');
}

export function getBaselinePath() {
  return path.join(getDataDir(), 'baseline.json');
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function loadConfig(pluginDir) {
  const base = readJsonSafe(path.join(pluginDir, 'config.json')) || {};
  const localOverride = readJsonSafe(path.join(pluginDir, 'config.local.json')) || {};
  const userOverride = readJsonSafe(path.join(getDataDir(), 'config.json')) || {};
  return {
    ...DEFAULT_CONFIG,
    ...base,
    ...localOverride,
    ...userOverride,
  };
}

export function isZh(config) {
  return String(config?.language || 'en').toLowerCase().startsWith('zh');
}

export function loadIndex() {
  const parsed = readJsonSafe(getIndexPath());
  if (parsed) {
    return {
      version: 1,
      chains: parsed.chains || {},
      sealed: parsed.sealed || {},
      sessionToRoot: parsed.sessionToRoot || {},
      pendingArchive: Array.isArray(parsed.pendingArchive) ? parsed.pendingArchive : [],
    };
  }
  return { version: 1, chains: {}, sealed: {}, sessionToRoot: {}, pendingArchive: [] };
}

export function saveIndex(index) {
  try {
    writeJsonAtomic(getIndexPath(), index);
  } catch {
    // ignore best-effort persistence errors
  }
}

export function escapeMdLinkText(text) {
  return String(text || '').replace(/([\[\]])/g, '\\$1');
}

export function toFileUrl(filePath) {
  const normalized = path.resolve(filePath).replace(/\\/g, '/');
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

export function getBrainDirs() {
  const dirs = [];
  if (process.env.CONTEXT_GUARD_BRAIN_DIR && process.env.CONTEXT_GUARD_BRAIN_DIR.trim()) {
    dirs.push(path.resolve(process.env.CONTEXT_GUARD_BRAIN_DIR.trim()));
  } else {
    dirs.push(path.join(os.homedir(), '.gemini', 'antigravity', 'brain'));
    dirs.push(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'));
  }
  return dirs.filter((d) => fs.existsSync(d));
}

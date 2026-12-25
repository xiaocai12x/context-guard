import { loadIndex, saveIndex } from './lib/store.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function rpc(lsAddr, csrf, method, body) {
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
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

async function waitUntilIdle(lsAddr, csrf, conversationId, maxWaitMs = 15000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const conv = await rpc(lsAddr, csrf, 'GetConversation', { conversationId });
      if (conv?.state?.runState === 'RUN_STATE_IDLE') {
        await sleep(500);
        return true;
      }
    } catch {
      return false;
    }
    await sleep(800);
  }
  return false;
}

async function main() {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const currentId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';

  const index = loadIndex();
  if (!index.pendingArchive.length) {
    console.log(JSON.stringify({ ok: true, archived: [], remaining: 0 }));
    return;
  }

  if (!lsAddr || !csrf) {
    console.error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN.');
    process.exit(1);
  }

  const archived = [];
  const remaining = [];

  for (const targetId of index.pendingArchive) {
    // Never archive the currently executing conversation (would self-cancel)
    if (!targetId || targetId === currentId) {
      if (targetId) remaining.push(targetId);
      continue;
    }
    try {
      await waitUntilIdle(lsAddr, csrf, targetId, 15000);
      await rpc(lsAddr, csrf, 'UpdateConversation', {
        conversationId: targetId,
        annotations: {
          archived: true,
          pinned: false,
        },
      });
      archived.push(targetId);

      if (index.sealed[targetId]) {
        index.sealed[targetId].archived = true;
      }
      const rootId = index.sessionToRoot[targetId];
      if (rootId && index.chains[rootId]?.sessions) {
        for (const s of index.chains[rootId].sessions) {
          if (s.id === targetId) s.archived = true;
        }
      }
    } catch (e) {
      // Keep in queue if transient failure, drop if conversation no longer exists (404)
      if (!String(e.message || '').includes('404')) {
        remaining.push(targetId);
      }
    }
  }

  index.pendingArchive = [...new Set(remaining)];
  saveIndex(index);
  console.log(JSON.stringify({ ok: true, archived, remaining: index.pendingArchive.length }));
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});

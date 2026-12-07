import { db, getKV, setKV } from './db.js';
import { getSettings } from './store.js';
import { makeFsrs, replayMemory, State } from './scheduler.js';

/**
 * Every card's full review history, oldest first: Anki history from imports plus reviews done here.
 * Each entry: { time, rating, state, duration, first?, reset? } where `state` is the card's state
 * before the review (ts-fsrs State) and `first` marks the very first study of the card.
 */
export async function cardHistories() {
  const byCard = new Map();
  const add = (cid, e) => {
    if (!byCard.has(cid)) byCard.set(cid, new Map());
    byCard.get(cid).set(e.time, e); // the same review imported twice, or also logged here, counts once
  };
  await db.ankiHistory.each((r) => add(r.cid, r));
  await db.reviews.each((r) =>
    add(r.cid, { time: r.time, rating: r.rating, state: r.prevState, duration: r.duration || 0, first: r.prevState === State.New }),
  );
  const out = new Map();
  for (const [cid, m] of byCard) out.set(cid, [...m.values()].sort((a, b) => a.time - b.time));
  return out;
}

/** History that starts with the card's first study, so replaying it gives its true memory state. */
const isComplete = (h) => h[h.findLastIndex((e) => e.reset) + 1]?.first;

/**
 * Rebuilds FSRS-7 memory (stability, fast stability, difficulty) by replaying each card's full
 * history with the current weights. Due dates stay as they are, like Anki does when parameters
 * change. Cards without their full history keep their current estimate.
 */
export async function recomputeMemory({ cids = null, onProgress = () => {} } = {}) {
  const f = await makeFsrs(await getSettings());
  const histories = await cardHistories();
  const wanted = cids && new Set(cids);
  const ids = [...histories.keys()].filter((id) => !wanted || wanted.has(id));
  let updated = 0;
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const cards = (await db.cards.bulkGet(chunk)).filter((c) => c && c.state !== State.New);
    const changes = [];
    for (const c of cards) {
      const h = histories.get(c.id);
      if (!isComplete(h)) continue;
      const m = replayMemory(f, h);
      if (m && (m.stability !== c.stability || m.stabilityFast !== c.stabilityFast || m.difficulty !== c.difficulty)) {
        // Upload the new memory, but don't make the card look newer than a review on another device
        changes.push({ key: c.id, changes: { ...m, __keepMod: true } });
      }
    }
    if (changes.length) await db.cards.bulkUpdate(changes);
    updated += changes.length;
    onProgress(Math.min(i + 400, ids.length), ids.length);
    await new Promise((r) => setTimeout(r)); // let the page breathe between chunks
  }
  return updated;
}

/** One-time move to FSRS-7: cards with their whole history get exact memory states. */
export async function migrateToFsrs7() {
  if (await getKV('fsrs7-migrated')) return;
  await recomputeMemory();
  await setKV('fsrs7-migrated', Date.now());
}

/** Review history as the CSV the FSRS optimiser reads. */
export async function historyCsv() {
  const lines = ['card_id,review_time,review_rating,review_state,review_duration'];
  let reviews = 0;
  for (const [cid, h] of await cardHistories()) {
    // A reset starts the card over: only what came after it describes the card's memory now
    const from = h.findLastIndex((e) => e.reset) + 1;
    for (const e of h.slice(from)) {
      if (!(e.rating >= 1 && e.rating <= 4)) continue;
      lines.push(`${cid},${e.time},${e.rating},${e.first ? 0 : e.state ?? 2},${Math.round(e.duration || 0)}`);
      reviews++;
    }
  }
  return { csv: lines.join('\n'), reviews };
}

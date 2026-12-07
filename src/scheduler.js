import { DefaultScheduler, State, Rating } from 'ts-fsrs';

export { State, Rating };
const DAY = 86_400_000;

export const defaultSettings = {
  newPerDay: 20,
  revPerDay: 200,
  retention: 0.9,
  learningSteps: '1m 10m',
  relearningSteps: '10m',
  maxIntervalDays: 36500,
  rolloverHour: 4,
  learnAheadMin: 20,
};

/**
 * An FSRS-7 scheduler for these settings. Personal weights from the optimiser are used when
 * present; otherwise FSRS-7's defaults. Learning steps are kept as set (as in Anki), rather than
 * letting the model replace them.
 */
export function makeFsrs(s) {
  const steps = (str) => String(str || '').split(/[\s,]+/).filter((x) => /^\d+(\.\d+)?[mhd]$/.test(x));
  return DefaultScheduler({
    version: 'FSRS-7',
    weights: s.fsrsWeights?.length === 34 ? s.fsrsWeights : undefined,
    desiredRetention: Number(s.retention) || 0.9,
    maximumInterval: Number(s.maxIntervalDays) || 36500,
    enableFuzz: true,
    enableShortTerm: true,
    learningSteps: steps(s.learningSteps),
    relearningSteps: steps(s.relearningSteps),
    allowModelOverride: false,
  });
}

/**
 * Memory state after a card's history: [{ time, rating }] in order, where a `reset` entry
 * (Anki's "forget") starts the card over. Returns null when there is nothing to replay.
 */
export function replayMemory(f, history) {
  let card = null;
  for (const h of history) {
    if (h.reset) {
      card = null;
      continue;
    }
    if (!(h.rating >= 1 && h.rating <= 4)) continue;
    const now = new Date(h.time);
    card = f.review({ card: card || f.newCard({ now }), grade: h.rating, now }).card;
  }
  return card && { stability: card.stability, stabilityFast: card.stabilityFast, difficulty: card.difficulty };
}

export function dayStart(now, rolloverHour) {
  const d = new Date(now);
  d.setHours(rolloverHour, 0, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

/** Anki revlog rows → replay history. Type 4 with no interval is a "forget"; 3 is cramming, skipped. */
export const ankiHistory = (logs) =>
  logs
    .filter((r) => r.type <= 4 && r.type !== 3)
    .map((r) => (r.type === 4 ? (r.ivl === 0 ? { time: r.id, reset: true } : null) : { time: r.id, rating: r.ease }))
    .filter(Boolean);

const safeJSON = (s) => {
  try {
    return JSON.parse(s || '{}') || {};
  } catch {
    return {};
  }
};

/** Converts an imported Anki card (with its revlog) into our FSRS-based card record. */
export function convertAnkiCard(c, crt, f) {
  const base = {
    id: c.id, nid: c.nid, did: c.did, ord: c.ord,
    reps: c.reps, lapses: c.lapses,
    suspended: c.queue === -1 ? 1 : 0,
    buriedUntil: 0, elapsed_days: 0, learning_steps: 0,
  };
  if (c.type === 0) {
    return { ...base, state: State.New, due: 0, newPos: c.due, stability: 0, stabilityFast: 0, difficulty: 0, scheduled_days: 0, last_review: null };
  }
  const state = c.type === 1 ? State.Learning : c.type === 3 ? State.Relearning : State.Review;
  // Review dues are day numbers counted from collection creation; learning dues are unix seconds.
  const due = c.due > 1e9 ? c.due * 1000 : (crt + c.due * 86400) * 1000;
  const data = safeJSON(c.data);
  const logs = c.revlog.filter((r) => r.type <= 4);

  let stability, stabilityFast, difficulty;
  const replayed = logs[0]?.type === 0 && replayMemory(f, ankiHistory(logs));
  if (replayed) {
    // Full history from the first study: replay it through FSRS-7
    ({ stability, stabilityFast, difficulty } = replayed);
  } else if (data.s && data.d) {
    // Anki already ran FSRS on this card (an older version, so the fast trace is estimated)
    stability = data.s;
    difficulty = data.d;
  } else {
    // No usable history: rough guess from the old SM-2 ease factor and interval
    stability = Math.max(c.ivl, 1);
    difficulty = Math.min(10, Math.max(1, 5 + (2500 - (c.factor || 2500)) / 200));
  }
  stabilityFast ??= stability * 0.8;
  const lastLog = [...logs].reverse().find((r) => r.type <= 3);
  const last_review = data.lrt ? data.lrt * 1000 : lastLog ? lastLog.id : state === State.Review ? due - c.ivl * DAY : Date.now();
  return {
    ...base, state, due, newPos: 0, stability, stabilityFast, difficulty,
    scheduled_days: state === State.Review ? c.ivl : 0, last_review,
  };
}

const STATUS = { [State.New]: 'new', [State.Learning]: 'learning', [State.Review]: 'review', [State.Relearning]: 'learning' };

const toFsrsCard = (c, now) => {
  const isNew = c.state === State.New;
  return {
    cardId: String(c.id),
    state: c.state,
    scheduleStatus: STATUS[c.state],
    dueAt: isNew ? now : new Date(c.due),
    lastReviewAt: c.last_review ? new Date(c.last_review) : null,
    stability: isNew ? 0 : c.stability,
    // Cards from before FSRS-7 have no fast trace yet; FSRS-7 starts it at 0.8 × stability
    stabilityFast: isNew ? 0 : c.stabilityFast || c.stability * 0.8,
    difficulty: isNew ? 0 : c.difficulty,
    scheduledDays: c.scheduled_days || 0,
    learningStep: c.learning_steps || 0,
    reps: c.reps || 0,
    lapses: c.lapses || 0,
  };
};

const fromFsrsCard = (fc) => ({
  due: fc.dueAt.getTime(),
  stability: fc.stability,
  stabilityFast: fc.stabilityFast,
  difficulty: fc.difficulty,
  scheduled_days: fc.scheduledDays,
  learning_steps: fc.learningStep,
  reps: fc.reps,
  lapses: fc.lapses,
  state: fc.state,
  last_review: fc.lastReviewAt ? fc.lastReviewAt.getTime() : null,
});

/** The four possible outcomes for a card right now, keyed by Rating. */
export function previewCard(card, f, now = Date.now()) {
  const at = new Date(now);
  const out = {};
  for (const p of f.preview({ card: toFsrsCard(card, at), now: at })) {
    out[p.grade] = { card: { ...card, ...fromFsrsCard(p.card) }, interval: p.card.dueAt.getTime() - now };
  }
  return out;
}

/** How likely the card is to be remembered right now (0–1); null for new cards. */
export function retrievability(card, f, now = Date.now()) {
  if (card.state === State.New || !card.last_review) return null;
  const c = toFsrsCard(card, new Date(now));
  return f.model.forgettingCurve(c, Math.max(0, (now - card.last_review) / DAY));
}

export function formatInterval(ms) {
  const min = ms / 60_000;
  if (min < 1) return '<1m';
  if (min < 60) return `${Math.round(min)}m`;
  const h = min / 60;
  if (h < 24) return `${Math.round(h)}h`;
  const d = h / 24;
  if (d < 30) return `${Math.round(d)}d`;
  if (d < 365) return `${(d / 30).toFixed(1).replace('.0', '')}mo`;
  return `${(d / 365).toFixed(1).replace('.0', '')}y`;
}

/** Deck names are "A::B::C"; returns the ids of a deck and everything under it. */
export function subtreeIds(decks, rootId) {
  const root = decks.find((d) => d.id === rootId);
  if (!root) return [];
  return decks.filter((d) => d.id === rootId || d.name.startsWith(root.name + '::')).map((d) => d.id);
}

function parentChain(byId, byName, deckId, rootId) {
  const chain = [];
  let d = byId.get(deckId);
  while (d) {
    chain.push(d.id);
    if (d.id === rootId) break;
    const parentName = d.name.split('::').slice(0, -1).join('::');
    d = parentName ? byName.get(parentName) : null;
  }
  return chain;
}

/**
 * Works out today's queues for one deck (including subdecks), honouring each deck's daily limits
 * the way Anki does: a card is only available if its deck and every parent up to the chosen deck
 * still have room.
 */
export function buildQueues({ decks, rootId, cards, todayLog, settings, now = Date.now() }) {
  const ids = new Set(subtreeIds(decks, rootId));
  const byId = new Map(decks.map((d) => [d.id, d]));
  const byName = new Map(decks.map((d) => [d.name, d]));
  const chains = new Map([...ids].map((id) => [id, parentChain(byId, byName, id, rootId)]));
  const dayEnd = dayStart(now, settings.rolloverHour) + DAY;
  const limitOf = (id) => {
    const d = byId.get(id);
    return {
      new: Number(d?.newPerDay ?? settings.newPerDay),
      rev: Number(d?.revPerDay ?? settings.revPerDay),
    };
  };

  // How much each deck (counting its subdecks) has already done today
  const remaining = new Map();
  for (const id of ids) {
    const sub = new Set(subtreeIds(decks, id));
    const done = todayLog.filter((l) => sub.has(l.did));
    const lim = limitOf(id);
    remaining.set(id, {
      new: lim.new - done.filter((l) => l.prevState === State.New).length,
      rev: lim.rev - done.filter((l) => l.prevState === State.Review).length,
    });
  }

  const active = cards.filter((c) => ids.has(c.did) && !c.suspended && !(c.buriedUntil > now));
  const take = (list, kind) => {
    const out = [];
    for (const c of list) {
      const chain = chains.get(c.did);
      if (chain.every((id) => (remaining.get(id)?.[kind] ?? 0) > 0)) {
        chain.forEach((id) => remaining.get(id)[kind]--);
        out.push(c);
      }
    }
    return out;
  };

  const learning = active
    .filter((c) => (c.state === State.Learning || c.state === State.Relearning) && c.due < dayEnd)
    .sort((a, b) => a.due - b.due);
  const review = take(
    active.filter((c) => c.state === State.Review && c.due < dayEnd).sort((a, b) => a.due - b.due),
    'rev',
  );
  const fresh = take(
    active.filter((c) => c.state === State.New).sort((a, b) => a.newPos - b.newPos || a.id - b.id),
    'new',
  );
  return { learning, review, new: fresh };
}

/** Picks the next card, Anki-style: due learning cards first, then reviews mixed with new cards. */
export function pickNext(queues, settings, now = Date.now(), lastId = null) {
  const dueLearning = queues.learning.filter((c) => c.due <= now);
  const avoidRepeat = (list) => (list.length > 1 && list[0].id === lastId ? list[1] : list[0]);
  if (dueLearning.length) return { card: avoidRepeat(dueLearning) };

  const r = queues.review.length;
  const n = queues.new.length;
  if (r || n) {
    // Spread new cards evenly through the reviews
    const showNew = n && (!r || Math.random() < n / (n + r));
    return { card: showNew ? queues.new[0] : queues.review[0] };
  }

  const ahead = queues.learning.filter((c) => c.due <= now + settings.learnAheadMin * 60_000);
  if (ahead.length) return { card: avoidRepeat(ahead) };
  if (queues.learning.length) return { waitUntil: queues.learning[0].due };
  return { done: true };
}

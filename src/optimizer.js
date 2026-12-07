import { getSettings, saveSettings } from './store.js';
import { historyCsv, recomputeMemory } from './memory.js';

/** Below this, the fitted weights are mostly noise; the defaults (fitted on millions of reviews) do better. */
export const MIN_REVIEWS = 400;

const parseSteps = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

/**
 * Fits the FSRS-7 weights to this person's own review history, in a worker.
 * Keeps them only if they predict recall better than the current ones, then
 * rebuilds every card's memory state with them. Due dates stay as they are.
 */
export async function optimize({ onProgress = () => {} } = {}) {
  const settings = await getSettings();
  const { csv, reviews } = await historyCsv();
  if (reviews < MIN_REVIEWS) return { status: 'too-few', reviews };

  const worker = new Worker(new URL('./optimizer.worker.js', import.meta.url), { type: 'module' });
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      worker.onerror = (e) => reject(new Error(e.message || 'The optimiser failed to start'));
      worker.onmessage = ({ data }) => {
        if (data.type === 'progress') onProgress(data.done, data.total);
        else if (data.type === 'error') reject(new Error(data.message));
        else resolve(data);
      };
      worker.postMessage({
        csv,
        nextDayStartsAt: Number(settings.rolloverHour) || 0,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || -new Date().getTimezoneOffset(),
        numRelearningSteps: parseSteps(settings.relearningSteps),
        current: settings.fsrsWeights,
      });
    });
  } finally {
    worker.terminate();
  }
  if (!result.weights) return { status: 'too-few', reviews };

  const better = result.after.logLoss < result.before.logLoss;
  const out = { status: better ? 'improved' : 'kept', reviews, before: result.before, after: result.after };
  // Remember the attempt either way, so the screen can say when it last checked
  const patch = { fsrsOptimizedAt: Date.now(), fsrsOptimizedReviews: reviews };
  if (better) patch.fsrsWeights = result.weights;
  await saveSettings(patch);
  if (better) await recomputeMemory();
  return out;
}

export async function resetWeights() {
  await saveSettings({ fsrsWeights: null, fsrsOptimizedAt: null, fsrsOptimizedReviews: null });
  await recomputeMemory();
}

// Runs the FSRS optimiser (Rust compiled to WebAssembly) off the main thread, so studying and
// scrolling stay smooth while it trains. One message in: the review history as CSV. Messages
// out: progress, then the fitted weights and how well each set of weights predicts your recall.
self.onmessage = async ({ data }) => {
  const post = (m) => self.postMessage(m);
  try {
    const fsrs = await import('@open-spaced-repetition/binding-wasm32-wasip1');
    const csv = new TextEncoder().encode(data.csv);
    const { items, cardIds } = fsrs.convertCsvToFsrsItemsWithCardIds(csv, data.nextDayStartsAt, data.timezone, 'FSRS-7');
    if (!items.length) return post({ type: 'done', weights: null, items: 0 });
    post({ type: 'progress', done: 0, total: 1 });
    const weights = await fsrs.computeParameters(items, {
      modelVersion: 'FSRS-7',
      enableShortTerm: true,
      cardIds,
      numRelearningSteps: data.numRelearningSteps,
      progress: (done, total) => post({ type: 'progress', done, total }),
    });
    const before = new fsrs.FSRSBinding(data.current?.length === weights.length ? data.current : undefined).evaluate(items, cardIds);
    const after = new fsrs.FSRSBinding(weights).evaluate(items, cardIds);
    post({ type: 'done', weights: [...weights], items: items.length, before: { ...before }, after: { ...after } });
  } catch (err) {
    post({ type: 'error', message: String(err?.message || err) });
  }
};

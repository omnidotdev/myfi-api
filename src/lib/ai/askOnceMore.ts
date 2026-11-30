/**
 * Ask the model once more when its first answer is unusable (blank, cut off,
 * malformed, or naming accounts outside the book's chart), so a stray bad
 * answer does not cost the workspace a categorization. `ask` returns null for
 * an unusable answer; an error (a 402 refusal, a gateway failure) is never
 * retried and propagates for the book AI runner to classify. Every call draws
 * on the workspace's included AI allowance, so the retry is capped at one
 * @param ask - One model call, returning the validated answer or null
 */
const askOnceMore = async <T>(
  ask: () => Promise<T | null>,
): Promise<T | null> => {
  const first = await ask();
  if (first !== null) return first;

  return ask();
};

export default askOnceMore;

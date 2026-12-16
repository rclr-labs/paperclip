export function toMilliLitersPerMin(p, ppl) {
  return Math.max(0, (((p * 60000) | 0) / ppl) | 0);
}

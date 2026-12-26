export const DEFAULT_BATCH_LIMIT = 5;
export const HARD_MAX_BATCH_LIMIT = 10;
export const ALLOWED_BATCH_SIZES = [5, 10];

export function normalizeBatchLimit(value, fallback = DEFAULT_BATCH_LIMIT) {
  const amount = Number(value);
  if (!Number.isInteger(amount) || amount < 1) return fallback;
  return Math.min(HARD_MAX_BATCH_LIMIT, amount);
}

export function isAllowedBatchSize(value) {
  return ALLOWED_BATCH_SIZES.includes(Number(value));
}

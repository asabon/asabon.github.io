export const DEFAULT_OWNERS = ['asabon', 'asabon-lab'];
export const DEFAULT_COOLDOWN_MINUTES = 55;
export const DEFAULT_MIN_COOLDOWN_MINUTES = 12;
export const DEFAULT_AVAILABLE_VALIDITY_MINUTES = 20;
export const DEFAULT_COMMIT_GRACE_MINUTES = 10;

export const LABEL_SKIPPED = 'ai: skipped';
export const LABEL_CHANGES_REQUESTED = 'ai: changes-requested';
export const LABEL_NOT_REVIEWED = 'ai: not-reviewed';
export const TARGET_LABELS = [
  LABEL_SKIPPED,
  LABEL_CHANGES_REQUESTED,
  LABEL_NOT_REVIEWED,
];

export const TRIGGER_COMMENT_BODY = '@coderabbitai review';
export const RATE_LIMIT_COMMAND_BODY = '@coderabbitai rate limit';
export const RATE_LIMIT_POLL_TIMEOUT_MS = 90 * 1000;
export const RATE_LIMIT_POLL_INTERVAL_MS = 5 * 1000;
export const RATE_LIMIT_SAFETY_MARGIN_MS = 60 * 1000;
export const GH_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export const NON_RETRYABLE_CR_COMMENT_RULES = [
  {
    pattern: /without an assigned CodeRabbit review seat/i,
    reason:
      'Skipping: PR was authored by a bot without an assigned CodeRabbit review seat.',
  },
  {
    pattern:
      /already reviewed the last commit|<summary>Action not completed<\/summary>[\s\S]*?\bReview skipped\./i,
    reason:
      'Skipping: CodeRabbit already reviewed the last commit (waiting for new commits).',
  },
];

/**
 * ISO 8601 日時文字列をエポックミリ秒に変換する。無効な場合は 0 を返す。
 * @param {string | null | undefined} isoDate
 * @returns {number}
 */
export function parseTimestampMs(isoDate) {
  if (!isoDate) return 0;
  const ms = Date.parse(isoDate);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * 配列の中から指定のタイムスタンプ取得関数で最大値（ミリ秒）を返す。
 * @template T
 * @param {T[]} items
 * @param {(item: T) => string | null | undefined} getTimestamp
 * @returns {number}
 */
export function getLatestTimestampMs(items, getTimestamp) {
  let latest = 0;
  for (const item of items) {
    const ms = parseTimestampMs(getTimestamp(item));
    if (ms > latest) latest = ms;
  }
  return latest;
}

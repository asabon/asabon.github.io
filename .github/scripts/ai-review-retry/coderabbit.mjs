import {
  RATE_LIMIT_COMMAND_BODY,
  RATE_LIMIT_SAFETY_MARGIN_MS,
  TRIGGER_COMMENT_BODY,
  getLatestTimestampMs,
  parseTimestampMs,
} from './constants.mjs';

/**
 * ユーザーログイン名が CodeRabbit Bot か判定する。
 * @param {string | null | undefined} login
 * @returns {boolean}
 */
export function isCodeRabbitAuthor(login) {
  return /coderabbitai/i.test(login ?? '');
}

/**
 * CodeRabbit のコメント本文からレートリミット状態を解析する。
 * @param {string | null | undefined} body
 * @returns {{ status: 'available', waitMinutes: 0 } | { status: 'rate_limited', waitMinutes: number } | null}
 */
export function parseCodeRabbitRateLimitBody(body) {
  if (!body) return null;
  if (/Reviews are available now\./i.test(body)) {
    return { status: 'available', waitMinutes: 0 };
  }

  const hmMatch = body.match(
    /available in (\d+)\s*hours?(?:\s*(?:and\s*)?(\d+)\s*minutes?)?/i,
  );
  if (hmMatch) {
    const hours = Number(hmMatch[1]);
    const minutes = hmMatch[2] ? Number(hmMatch[2]) : 0;
    return { status: 'rate_limited', waitMinutes: hours * 60 + minutes };
  }

  const minMatch = body.match(/available in (\d+)\s*minutes?/i);
  if (minMatch) {
    return { status: 'rate_limited', waitMinutes: Number(minMatch[1]) };
  }

  const secMatch = body.match(/available in (\d+)\s*seconds?/i);
  if (secMatch) {
    const waitMinutes = Math.max(1, Math.ceil(Number(secMatch[1]) / 60));
    return { status: 'rate_limited', waitMinutes };
  }

  return null;
}

/**
 * `@coderabbitai rate limit` への返信コメント（レビュー試行以外の純粋な照会返信）か判定する。
 * @param {{ user?: { login?: string }, body?: string }} comment
 * @returns {boolean}
 */
export function isRateLimitQueryReply(comment) {
  const body = comment.body ?? '';
  if (!isCodeRabbitAuthor(comment.user?.login)) return false;
  if (/Review rate limited/i.test(body)) return false;
  return parseCodeRabbitRateLimitBody(body) !== null;
}

/**
 * 直近の AI アクティビティの最大タイムスタンプとその発生元を特定する。
 * @param {{ lastTriggerMs: number, lastCrCommentMs: number, lastCrReviewMs: number }} timestamps
 * @returns {{ latestAiMs: number, latestAiSource: 'trigger' | 'cr_comment' | 'cr_review' | 'none' }}
 */
function resolveLatestAiActivity({
  lastTriggerMs,
  lastCrCommentMs,
  lastCrReviewMs,
}) {
  const candidates = [
    { source: /** @type {const} */ ('cr_review'), ms: lastCrReviewMs },
    { source: /** @type {const} */ ('cr_comment'), ms: lastCrCommentMs },
    { source: /** @type {const} */ ('trigger'), ms: lastTriggerMs },
  ];

  let latestAiMs = 0;
  /** @type {'trigger' | 'cr_comment' | 'cr_review' | 'none'} */
  let latestAiSource = 'none';

  for (const candidate of candidates) {
    if (candidate.ms > latestAiMs) {
      latestAiMs = candidate.ms;
      latestAiSource = candidate.source;
    }
  }

  return { latestAiMs, latestAiSource };
}

/**
 * コメント・レビュー配列から直近の AI アクティビティ時刻（ミリ秒）と発生元を抽出する。
 * @param {{
 *   comments: Array<{ user?: { login?: string }, body?: string, created_at?: string }>,
 *   reviews: Array<{ user?: { login?: string }, submitted_at?: string }>,
 * }} params
 * @returns {{ latestAiMs: number, latestAiSource: 'trigger' | 'cr_comment' | 'cr_review' | 'none' }}
 */
export function extractLatestAiActivity({ comments, reviews }) {
  const triggerComments = comments.filter((c) =>
    (c.body ?? '').includes(TRIGGER_COMMENT_BODY),
  );
  const crComments = comments.filter(
    (c) => isCodeRabbitAuthor(c.user?.login) && !isRateLimitQueryReply(c),
  );
  const crReviews = reviews.filter((r) => isCodeRabbitAuthor(r.user?.login));

  const lastTriggerMs = getLatestTimestampMs(
    triggerComments,
    (c) => c.created_at,
  );
  const lastCrCommentMs = getLatestTimestampMs(
    crComments,
    (c) => c.created_at,
  );
  const lastCrReviewMs = getLatestTimestampMs(
    crReviews,
    (r) => r.submitted_at,
  );

  return resolveLatestAiActivity({
    lastTriggerMs,
    lastCrCommentMs,
    lastCrReviewMs,
  });
}

/**
 * コメント一覧から直近の `@coderabbitai rate limit` 照会および CodeRabbit のレートリミット返信状態を抽出する。
 * @param {Array<{ user?: { login?: string }, body?: string, created_at?: string }>} comments
 * @returns {{
 *   lastRateLimitCheckMs: number,
 *   latestReplyMs: number,
 *   latestReplyStatus: 'available' | 'rate_limited' | 'none',
 *   resetAtMs: number,
 *   availableAtMs: number,
 * }}
 */
export function extractRateLimitState(comments) {
  const checkComments = comments.filter((c) =>
    (c.body ?? '').includes(RATE_LIMIT_COMMAND_BODY),
  );
  const lastRateLimitCheckMs = getLatestTimestampMs(
    checkComments,
    (c) => c.created_at,
  );

  let latestReplyMs = 0;
  /** @type {'available' | 'rate_limited' | 'none'} */
  let latestReplyStatus = 'none';
  let resetAtMs = 0;
  let availableAtMs = 0;

  for (const comment of comments) {
    if (!isCodeRabbitAuthor(comment.user?.login)) continue;
    const parsed = parseCodeRabbitRateLimitBody(comment.body);
    if (!parsed) continue;
    const createdMs = parseTimestampMs(comment.created_at);
    if (createdMs <= 0 || createdMs < latestReplyMs) continue;

    latestReplyMs = createdMs;
    latestReplyStatus = parsed.status;
    if (parsed.status === 'available') {
      availableAtMs = createdMs;
      resetAtMs = 0;
    } else {
      // 表示分数の端数切り捨てによる境界再制限を避けるため +1分の安全マージンを加算する
      resetAtMs =
        createdMs + parsed.waitMinutes * 60 * 1000 + RATE_LIMIT_SAFETY_MARGIN_MS;
      availableAtMs = 0;
    }
  }

  return {
    lastRateLimitCheckMs,
    latestReplyMs,
    latestReplyStatus,
    resetAtMs,
    availableAtMs,
  };
}

/**
 * 2つのレートリミット状態をマージし、リポジトリ単位で最新の照会時刻・最新返信を保持する。
 * @param {ReturnType<typeof extractRateLimitState> | undefined} prev
 * @param {ReturnType<typeof extractRateLimitState> | undefined} next
 * @returns {ReturnType<typeof extractRateLimitState>}
 */
export function mergeRateLimitStates(prev, next) {
  if (!prev) {
    return (
      next ?? {
        lastRateLimitCheckMs: 0,
        latestReplyMs: 0,
        latestReplyStatus: 'none',
        resetAtMs: 0,
        availableAtMs: 0,
      }
    );
  }
  if (!next) return prev;

  const useNextReply = next.latestReplyMs > prev.latestReplyMs;
  return {
    lastRateLimitCheckMs: Math.max(
      prev.lastRateLimitCheckMs,
      next.lastRateLimitCheckMs,
    ),
    latestReplyMs: useNextReply ? next.latestReplyMs : prev.latestReplyMs,
    latestReplyStatus: useNextReply
      ? next.latestReplyStatus
      : prev.latestReplyStatus,
    resetAtMs: useNextReply ? next.resetAtMs : prev.resetAtMs,
    availableAtMs: useNextReply ? next.availableAtMs : prev.availableAtMs,
  };
}

/**
 * CodeRabbit からの「利用可能」返信が直近の AI アクティビティより新しく、有効期限内か判定する。
 * @param {ReturnType<typeof extractRateLimitState>} rateLimitState
 * @param {number} latestAiMs
 * @param {number} nowMs
 * @param {number} availableValidityMs
 * @returns {boolean}
 */
export function isRateLimitAvailableFresh(
  rateLimitState,
  latestAiMs,
  nowMs,
  availableValidityMs,
) {
  return (
    rateLimitState.latestReplyStatus === 'available' &&
    rateLimitState.availableAtMs > latestAiMs &&
    nowMs - rateLimitState.availableAtMs < availableValidityMs
  );
}

/**
 * 直近の `@coderabbitai rate limit` 照会が未返信（待機中）または最小クールダウン内か判定する。
 * @param {ReturnType<typeof extractRateLimitState>} rateLimitState
 * @param {number} nowMs
 * @param {number} minCooldownMs
 * @param {number} cooldownMs
 * @returns {boolean}
 */
export function hasRecentOrPendingRateLimitCheck(
  rateLimitState,
  nowMs,
  minCooldownMs,
  cooldownMs,
) {
  const { lastRateLimitCheckMs, latestReplyMs } = rateLimitState;
  if (lastRateLimitCheckMs <= 0) return false;
  const elapsedMs = nowMs - lastRateLimitCheckMs;
  if (lastRateLimitCheckMs > latestReplyMs) {
    return elapsedMs < cooldownMs;
  }
  return elapsedMs < minCooldownMs;
}

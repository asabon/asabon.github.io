import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEFAULT_OWNERS = ['asabon', 'asabon-lab'];
const DEFAULT_COOLDOWN_MINUTES = 55;
const DEFAULT_MIN_COOLDOWN_MINUTES = 12;
const DEFAULT_AVAILABLE_VALIDITY_MINUTES = 20;
const DEFAULT_COMMIT_GRACE_MINUTES = 10;
const LABEL_SKIPPED = 'ai: skipped';
const LABEL_CHANGES_REQUESTED = 'ai: changes-requested';
const LABEL_NOT_REVIEWED = 'ai: not-reviewed';
const TARGET_LABELS = [LABEL_SKIPPED, LABEL_CHANGES_REQUESTED, LABEL_NOT_REVIEWED];
const TRIGGER_COMMENT_BODY = '@coderabbitai review';
const RATE_LIMIT_COMMAND_BODY = '@coderabbitai rate limit';
const RATE_LIMIT_POLL_TIMEOUT_MS = 90 * 1000;
const RATE_LIMIT_POLL_INTERVAL_MS = 5 * 1000;
const RATE_LIMIT_SAFETY_MARGIN_MS = 60 * 1000;
const GH_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const NON_RETRYABLE_CR_COMMENT_RULES = [
  {
    pattern: /without an assigned CodeRabbit review seat/i,
    reason: 'Skipping: PR was authored by a bot without an assigned CodeRabbit review seat.',
  },
  {
    pattern: /already reviewed the last commit|<summary>Action not completed<\/summary>[\s\S]*?\bReview skipped\./i,
    reason: 'Skipping: CodeRabbit already reviewed the last commit (waiting for new commits).',
  },
];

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
function isRateLimitQueryReply(comment) {
  const login = comment.user?.login ?? '';
  const body = comment.body ?? '';
  if (!/coderabbitai/i.test(login)) return false;
  if (/Review rate limited/i.test(body)) return false;
  return parseCodeRabbitRateLimitBody(body) !== null;
}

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
function getLatestTimestampMs(items, getTimestamp) {
  let latest = 0;
  for (const item of items) {
    const ms = parseTimestampMs(getTimestamp(item));
    if (ms > latest) latest = ms;
  }
  return latest;
}

/**
 * 直近の AI アクティビティの最大タイムスタンプとその発生元を特定する。
 * @param {{ lastTriggerMs: number, lastCrCommentMs: number, lastCrReviewMs: number }} timestamps
 * @returns {{ latestAiMs: number, latestAiSource: 'trigger' | 'cr_comment' | 'cr_review' | 'none' }}
 */
function resolveLatestAiActivity({ lastTriggerMs, lastCrCommentMs, lastCrReviewMs }) {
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
    (c) => /coderabbitai/i.test(c.user?.login ?? '') && !isRateLimitQueryReply(c),
  );
  const crReviews = reviews.filter((r) =>
    /coderabbitai/i.test(r.user?.login ?? ''),
  );

  const lastTriggerMs = getLatestTimestampMs(triggerComments, (c) => c.created_at);
  const lastCrCommentMs = getLatestTimestampMs(crComments, (c) => c.created_at);
  const lastCrReviewMs = getLatestTimestampMs(crReviews, (r) => r.submitted_at);

  return resolveLatestAiActivity({
    lastTriggerMs,
    lastCrCommentMs,
    lastCrReviewMs,
  });
}

/**
 * コメント配列から直近のレートリミット照会時刻・解除予定時刻・利用可能確認時刻を抽出する。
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
    if (!/coderabbitai/i.test(comment.user?.login ?? '')) continue;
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
 * CodeRabbit からの「利用可能」返信が直近の AI アクティビティより新しく、有効期限内か判定する。
 * @param {ReturnType<typeof extractRateLimitState>} rateLimitState
 * @param {number} latestAiMs
 * @param {number} nowMs
 * @param {number} availableValidityMs
 * @returns {boolean}
 */
function isRateLimitAvailableFresh(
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
function hasRecentOrPendingRateLimitCheck(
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

/**
 * コミット直後の待機ガード（自動レビュー進行中との重複キック防止）を判定する。
 * @param {number} latestCommitMs
 * @param {number} nowMs
 * @param {number} commitGraceMinutes
 * @returns {string | null} スキップ理由。待機不要なら null。
 */
function getCommitGraceSkipReason(latestCommitMs, nowMs, commitGraceMinutes) {
  const commitGraceMs = commitGraceMinutes * 60 * 1000;
  if (commitGraceMinutes > 0 && latestCommitMs > 0) {
    const commitDiffMs = nowMs - latestCommitMs;
    if (commitDiffMs >= 0 && commitDiffMs < commitGraceMs) {
      const commitElapsedMin = Math.floor(commitDiffMs / 60000);
      return `Skipping: Latest commit was only ${commitElapsedMin}m ago (waiting ${commitGraceMinutes}m for automatic review).`;
    }
  }
  return null;
}

/**
 * PR の現在の状態からレビュー再キックを実行すべきか判定する。
 *
 * @param {object} params
 * @param {string[]} params.labels
 * @param {string | null | undefined} params.latestCommitDate
 * @param {Array<{ user?: { login?: string }, body?: string, created_at?: string }>} params.comments
 * @param {Array<{ user?: { login?: string }, submitted_at?: string }>} params.reviews
 * @param {number} [params.nowMs]
 * @param {number} [params.cooldownMinutes]
 * @param {number} [params.minCooldownMinutes]
 * @param {number} [params.commitGraceMinutes]
 * @returns {{
 *   shouldTrigger: boolean,
 *   needsRateLimitCheck: boolean,
 *   cooldownOnlySkip: boolean,
 *   reason: string,
 *   diagnostics: {
 *     labels: string[],
 *     latestCommitIso: string,
 *     latestAiIso: string,
 *     latestAiMs: number,
 *     latestAiSource: 'trigger' | 'cr_comment' | 'cr_review' | 'none',
 *     cooldownElapsedMin: number | null,
 *     rateLimitState: ReturnType<typeof extractRateLimitState>,
 *   }
 * }}
 */
export function evaluatePrRetry({
  labels,
  latestCommitDate,
  comments,
  reviews,
  nowMs = Date.now(),
  cooldownMinutes = DEFAULT_COOLDOWN_MINUTES,
  minCooldownMinutes = DEFAULT_MIN_COOLDOWN_MINUTES,
  commitGraceMinutes = DEFAULT_COMMIT_GRACE_MINUTES,
}) {
  const hasSkipped = labels.includes(LABEL_SKIPPED);
  const hasChangesRequested = labels.includes(LABEL_CHANGES_REQUESTED);
  const latestCommitMs = parseTimestampMs(latestCommitDate);

  const crComments = comments.filter(
    (c) => /coderabbitai/i.test(c.user?.login ?? '') && !isRateLimitQueryReply(c),
  );
  const crReviews = reviews.filter((r) =>
    /coderabbitai/i.test(r.user?.login ?? ''),
  );

  const lastCrReviewMs = getLatestTimestampMs(crReviews, (r) => r.submitted_at);
  const { latestAiMs, latestAiSource } = extractLatestAiActivity({
    comments,
    reviews,
  });
  const rateLimitState = extractRateLimitState(comments);

  const cooldownElapsedMin =
    latestAiMs > 0 ? Math.floor((nowMs - latestAiMs) / 60000) : null;

  const diagnostics = {
    labels,
    latestCommitIso: latestCommitMs > 0 ? new Date(latestCommitMs).toISOString() : 'none',
    latestAiIso: latestAiMs > 0 ? new Date(latestAiMs).toISOString() : 'none',
    latestAiMs,
    latestAiSource,
    cooldownElapsedMin,
    rateLimitState,
  };

  // ai: changes-requested が付いており、かつ ai: skipped でない場合:
  // 直近の AI レビュー以降に新しいコミットがプッシュされていなければスキップ（修正待ち）
  if (hasChangesRequested && !hasSkipped) {
    if (latestAiMs > 0 && latestCommitMs <= latestAiMs) {
      return {
        shouldTrigger: false,
        needsRateLimitCheck: false,
        cooldownOnlySkip: false,
        reason: 'Skipping: No new commits pushed since last review/trigger (waiting for user changes).',
        diagnostics,
      };
    }
  }

  // フェイルセーフ1: ラベルが ai: skipped のまま等であっても、最新コミット以降に
  // CodeRabbit による Pull Request Review が既に投稿されていればスキップ
  if (lastCrReviewMs > 0 && latestCommitMs <= lastCrReviewMs) {
    return {
      shouldTrigger: false,
      needsRateLimitCheck: false,
      cooldownOnlySkip: false,
      reason: 'Skipping: CodeRabbit review already exists for the latest commit (waiting for new commits).',
      diagnostics,
    };
  }

  // フェイルセーフ2: 最新コミット以降に CodeRabbit が「レビュー済み」や「ボットのシート未割り当て」など
  // 再キックしてもレビューされないコメントを返している場合はスキップ
  if (latestAiMs > 0 && latestCommitMs <= latestAiMs) {
    const crCommentsSinceLatestCommit = crComments.filter(
      (c) => parseTimestampMs(c.created_at) >= latestCommitMs,
    );
    for (const rule of NON_RETRYABLE_CR_COMMENT_RULES) {
      if (crCommentsSinceLatestCommit.some((c) => rule.pattern.test(c.body ?? ''))) {
        return {
          shouldTrigger: false,
          needsRateLimitCheck: false,
          cooldownOnlySkip: false,
          reason: rule.reason,
          diagnostics,
        };
      }
    }
  }

  // コミット直後の待機ガード（自動レビュー進行中との重複キックを防止）
  const commitGraceReason = getCommitGraceSkipReason(
    latestCommitMs,
    nowMs,
    commitGraceMinutes,
  );
  if (commitGraceReason) {
    return {
      shouldTrigger: false,
      needsRateLimitCheck: false,
      cooldownOnlySkip: false,
      reason: commitGraceReason,
      diagnostics,
    };
  }

  // 動的クールダウン判定
  const cooldownMs = cooldownMinutes * 60 * 1000;
  const minCooldownMs = minCooldownMinutes * 60 * 1000;
  const availableValidityMs = DEFAULT_AVAILABLE_VALIDITY_MINUTES * 60 * 1000;

  // 1) 最低安全クールダウン未満は常に待機（レビュー生成中の重複や連続照会を防止）
  if (latestAiMs > 0 && nowMs - latestAiMs < minCooldownMs) {
    return {
      shouldTrigger: false,
      needsRateLimitCheck: false,
      cooldownOnlySkip: false,
      reason: `Skipping: Last AI activity was only ${cooldownElapsedMin}m ago (Cooldown: ${cooldownMinutes}m).`,
      diagnostics,
    };
  }

  // 2) 直近のレートリミット情報に基づく動的判定（latestAiMs === 0 の場合も含めて評価）
  if (
    rateLimitState.latestReplyStatus === 'rate_limited' &&
    rateLimitState.latestReplyMs >= latestAiMs
  ) {
    if (nowMs < rateLimitState.resetAtMs) {
      const remainingMin = Math.ceil((rateLimitState.resetAtMs - nowMs) / 60000);
      return {
        shouldTrigger: false,
        needsRateLimitCheck: false,
        cooldownOnlySkip: true,
        reason: `Skipping: Rate limit active (reset in ~${remainingMin}m).`,
        diagnostics,
      };
    }
  } else if (
    isRateLimitAvailableFresh(
      rateLimitState,
      latestAiMs,
      nowMs,
      availableValidityMs,
    )
  ) {
    // 直近で「利用可能」と確認済みなら 55分を待たずに即トリガー可能
  } else if (latestAiMs > 0 && nowMs - latestAiMs < cooldownMs) {
    const recentlyChecked = hasRecentOrPendingRateLimitCheck(
      rateLimitState,
      nowMs,
      minCooldownMs,
      cooldownMs,
    );
    return {
      shouldTrigger: false,
      needsRateLimitCheck: !recentlyChecked,
      cooldownOnlySkip: true,
      reason: `Skipping: Last AI activity was only ${cooldownElapsedMin}m ago (Cooldown: ${cooldownMinutes}m).`,
      diagnostics,
    };
  }

  const reason =
    hasChangesRequested && !hasSkipped
      ? 'Detected new commit(s) after last review for changes-requested PR.'
      : 'Eligible for review retry.';

  return {
    shouldTrigger: true,
    needsRateLimitCheck: false,
    cooldownOnlySkip: false,
    reason,
    diagnostics,
  };
}

/**
 * GitHub Actions の Job Summary 向け Markdown テーブルを生成する。
 * @param {object} params
 * @param {string} params.runAtIso
 * @param {number} params.cooldownMinutes
 * @param {Array<{
 *   repo: string,
 *   number: number,
 *   action: 'Triggered' | 'Skipped' | 'Deferred',
 *   labels?: string[],
 *   latestCommitIso?: string,
 *   latestAiIso?: string,
 *   latestAiSource?: string,
 *   cooldownElapsedMin?: number | null,
 *   reason: string,
 *   commentUrl?: string,
 * }>} params.records
 * @returns {string}
 */
export function buildSummaryMarkdown({ runAtIso, cooldownMinutes, records }) {
  const lines = [
    '## AI Review Retry Orchestrator Summary',
    '',
    `- **Run at (UTC)**: \`${runAtIso}\``,
    `- **Cooldown**: \`${cooldownMinutes}m\``,
    `- **Candidate PRs found**: \`${records.length}\``,
    '',
  ];

  if (records.length === 0) {
    lines.push('No target PRs were found across configured owners.');
    lines.push('');
    return lines.join('\n');
  }

  lines.push(
    '| PR | Labels | Latest Commit | Latest AI (Source) | Result | Reason |',
  );
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');

  for (const rec of records) {
    const prLink = `[${rec.repo}#${rec.number}](https://github.com/${rec.repo}/pull/${rec.number})`;
    const labelsText = rec.labels?.length ? rec.labels.map((l) => `\`${l}\``).join(', ') : '-';
    const commitText = rec.latestCommitIso ? `\`${rec.latestCommitIso}\`` : '-';
    const aiText =
      rec.latestAiIso && rec.latestAiIso !== 'none'
        ? `\`${rec.latestAiIso}\` (${rec.latestAiSource}, ${rec.cooldownElapsedMin ?? '?'}m ago)`
        : rec.latestAiIso === 'none'
          ? '`none`'
          : '-';
    const resultText =
      rec.action === 'Triggered' && rec.commentUrl
        ? `[Triggered](${rec.commentUrl})`
        : rec.action;
    const escapedReason = rec.reason.replace(/\|/g, '\\|');

    lines.push(
      `| ${prLink} | ${labelsText} | ${commitText} | ${aiText} | ${resultText} | ${escapedReason} |`,
    );
  }

  lines.push('');
  return lines.join('\n');
}

function formatErrorFirstLine(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0] || 'Unknown error';
}

/**
 * gh CLI を実行して標準出力を返す。
 * @param {string[]} args
 * @returns {string}
 */
function runGh(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: GH_MAX_BUFFER_BYTES,
  }).trim();
}

/**
 * gh CLI で JSON レスポンスを取得する。
 * @param {string[]} args
 * @returns {any}
 */
function runGhJson(args) {
  const output = runGh(args);
  return output ? JSON.parse(output) : null;
}

/**
 * GitHub Search API (search/issues) のページ配列を検証し、PR 一覧（重複排除・古い順ソート済み）へ変換する。
 * @param {any[]} pages
 * @returns {Array<{ repo: string, number: number, updatedAtMs: number }>}
 */
export function parseSearchIssuesPages(pages) {
  if (!Array.isArray(pages)) {
    return [];
  }
  if (pages.some((page) => page?.incomplete_results)) {
    throw new Error('GitHub search API returned incomplete_results: true.');
  }

  const seen = new Set();
  const targets = [];
  const items = pages.flatMap((page) => page?.items ?? []);

  for (const item of items) {
    const repo = item.repository_url?.replace(
      /^https:\/\/api\.github\.com\/repos\//,
      '',
    );
    const number = item.number;
    if (!repo || !number) continue;

    const key = `${repo}#${number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      repo,
      number,
      updatedAtMs: parseTimestampMs(item.updated_at),
    });
  }

  return targets.sort(
    (a, b) =>
      a.updatedAtMs - b.updatedAtMs ||
      `${a.repo}#${a.number}`.localeCompare(`${b.repo}#${b.number}`),
  );
}

/**
 * GitHub Search API (search/issues) でクエリに一致する PR 一覧を取得する。
 * @param {string} q
 * @returns {Array<{ repo: string, number: number, updatedAtMs: number }>}
 */
function searchPrsByQuery(q) {
  const pages =
    runGhJson([
      'api',
      '--paginate',
      '--slurp',
      '-X',
      'GET',
      'search/issues',
      '-f',
      `q=${q}`,
      '-f',
      'per_page=100',
    ]) ?? [];

  return parseSearchIssuesPages(pages);
}

/**
 * 指定オーナー配下の対象オープン PR（重複排除・古い順ソート済み）を検索する。
 * サーバー側で対象ラベルの OR 検索＋ページネーションを行い、1 オーナー 1 回の検索で漏れなく取得する。
 * @param {string} owner
 * @returns {Array<{ repo: string, number: number, updatedAtMs: number }>}
 */
function searchTargetPrs(owner) {
  const labelQuery = TARGET_LABELS.map((l) => `"${l}"`).join(',');
  return searchPrsByQuery(
    `is:open is:pr is:public user:${owner} label:${labelQuery}`,
  );
}

/**
 * 指定オーナー配下で直近（sinceIso 以降）に更新された PR（クローズ・マージ済み含む）を検索する。
 * @param {string} owner
 * @param {string} sinceIso
 * @returns {Array<{ repo: string, number: number, updatedAtMs: number }>}
 */
function searchRecentPrs(owner, sinceIso) {
  return searchPrsByQuery(
    `is:pr is:public user:${owner} updated:>=${sinceIso}`,
  );
}

/**
 * 2つのレートリミット状態からより新しい方の情報をマージして返す。
 * @param {ReturnType<typeof extractRateLimitState> | undefined} prev
 * @param {ReturnType<typeof extractRateLimitState> | undefined} next
 * @returns {ReturnType<typeof extractRateLimitState>}
 */
function mergeRateLimitStates(prev, next) {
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
 * 評価済みの候補 PR 群から、リポジトリ単位クールダウンと公平性（待機時間順）を考慮して
 * 次にレビューをトリガーする 1 件を選択する。
 *
 * @param {object} params
 * @param {Array<{
 *   repo: string,
 *   number: number,
 *   updatedAtMs: number,
 *   result: ReturnType<typeof evaluatePrRetry>,
 * }>} params.evaluatedPrs
 * @param {Set<string>} [params.failedRepos]
 * @param {Map<string, number>} [params.externalRepoLatestAiMs]
 * @param {Map<string, ReturnType<typeof extractRateLimitState>>} [params.externalRepoRateLimitStates]
 * @param {number} [params.nowMs]
 * @param {number} [params.cooldownMinutes]
 * @param {number} [params.minCooldownMinutes]
 * @returns {{
 *   selected: { repo: string, number: number, updatedAtMs: number, result: ReturnType<typeof evaluatePrRetry> } | null,
 *   rateLimitCandidate: { repo: string, number: number, updatedAtMs: number, result: ReturnType<typeof evaluatePrRetry>, reason: string } | null,
 *   deferred: Array<{ repo: string, number: number, updatedAtMs: number, result: ReturnType<typeof evaluatePrRetry> }>,
 *   skipped: Array<{ repo: string, number: number, updatedAtMs: number, result: ReturnType<typeof evaluatePrRetry>, reason: string }>,
 * }}
 */
export function selectNextPrToTrigger({
  evaluatedPrs,
  failedRepos = new Set(),
  externalRepoLatestAiMs = new Map(),
  externalRepoRateLimitStates = new Map(),
  nowMs = Date.now(),
  cooldownMinutes = DEFAULT_COOLDOWN_MINUTES,
  minCooldownMinutes = DEFAULT_MIN_COOLDOWN_MINUTES,
}) {
  const repoLatestAiMs = new Map(externalRepoLatestAiMs);
  const repoRateLimitStates = new Map(externalRepoRateLimitStates);

  for (const item of evaluatedPrs) {
    const aiMs = item.result.diagnostics.latestAiMs ?? 0;
    const prev = repoLatestAiMs.get(item.repo) ?? 0;
    if (aiMs > prev) {
      repoLatestAiMs.set(item.repo, aiMs);
    }
    if (item.result.diagnostics.rateLimitState) {
      repoRateLimitStates.set(
        item.repo,
        mergeRateLimitStates(
          repoRateLimitStates.get(item.repo),
          item.result.diagnostics.rateLimitState,
        ),
      );
    }
  }

  const cooldownMs = cooldownMinutes * 60 * 1000;
  const minCooldownMs = minCooldownMinutes * 60 * 1000;
  const availableValidityMs = DEFAULT_AVAILABLE_VALIDITY_MINUTES * 60 * 1000;
  const eligible = [];
  const rateLimitCandidates = [];
  const skipped = [];

  const compareWaitOrder = (a, b) => {
    const repoAiDiff =
      (repoLatestAiMs.get(a.repo) ?? 0) - (repoLatestAiMs.get(b.repo) ?? 0);
    if (repoAiDiff !== 0) return repoAiDiff;

    const prAiDiff =
      (a.result.diagnostics.latestAiMs ?? 0) -
      (b.result.diagnostics.latestAiMs ?? 0);
    if (prAiDiff !== 0) return prAiDiff;

    const updatedDiff = a.updatedAtMs - b.updatedAtMs;
    if (updatedDiff !== 0) return updatedDiff;

    return `${a.repo}#${a.number}`.localeCompare(`${b.repo}#${b.number}`);
  };

  for (const item of evaluatedPrs) {
    if (failedRepos.has(item.repo)) {
      skipped.push({
        ...item,
        reason: `Skipping: Excluded because another PR evaluation failed in ${item.repo}.`,
      });
      continue;
    }

    const repoAiMs = repoLatestAiMs.get(item.repo) ?? 0;
    const repoElapsedMin =
      repoAiMs > 0 ? Math.floor((nowMs - repoAiMs) / 60000) : null;
    const repoRl = mergeRateLimitStates(repoRateLimitStates.get(item.repo), undefined);

    if (!item.result.shouldTrigger && !item.result.cooldownOnlySkip) {
      skipped.push({ ...item, reason: item.result.reason });
      continue;
    }

    if (repoAiMs > 0 && nowMs - repoAiMs < minCooldownMs) {
      skipped.push({
        ...item,
        reason: `Skipping: Another PR in ${item.repo} had AI activity ${repoElapsedMin}m ago (Repo cooldown: ${cooldownMinutes}m).`,
      });
      continue;
    }

    const repoRateLimited =
      repoRl.latestReplyStatus === 'rate_limited' &&
      repoRl.latestReplyMs >= repoAiMs &&
      nowMs < repoRl.resetAtMs;
    if (repoRateLimited) {
      const remainingMin = Math.ceil((repoRl.resetAtMs - nowMs) / 60000);
      skipped.push({
        ...item,
        reason: `Skipping: Rate limit active in ${item.repo} (reset in ~${remainingMin}m).`,
      });
      continue;
    }

    const repoAvailable = isRateLimitAvailableFresh(
      repoRl,
      repoAiMs,
      nowMs,
      availableValidityMs,
    );
    const repoResetPassed =
      repoRl.latestReplyStatus === 'rate_limited' &&
      repoRl.latestReplyMs >= repoAiMs &&
      nowMs >= repoRl.resetAtMs;

    if (!repoAvailable && !repoResetPassed && repoAiMs > 0 && nowMs - repoAiMs < cooldownMs) {
      const repoRecentlyChecked = hasRecentOrPendingRateLimitCheck(
        repoRl,
        nowMs,
        minCooldownMs,
        cooldownMs,
      );
      const reason = repoRecentlyChecked
        ? `Skipping: Waiting for recent rate limit check in ${item.repo} (Cooldown: ${cooldownMinutes}m).`
        : item.result.shouldTrigger
          ? `Skipping: Another PR in ${item.repo} had AI activity ${repoElapsedMin}m ago (Repo cooldown: ${cooldownMinutes}m).`
          : item.result.reason;
      if (!repoRecentlyChecked) {
        rateLimitCandidates.push({ ...item, reason });
      } else {
        skipped.push({ ...item, reason });
      }
      continue;
    }

    eligible.push(item);
  }

  eligible.sort(compareWaitOrder);

  const selected = eligible[0] ?? null;
  let rateLimitCandidate = null;

  if (!selected && rateLimitCandidates.length > 0) {
    rateLimitCandidates.sort(compareWaitOrder);
    rateLimitCandidate = rateLimitCandidates[0];
    skipped.push(...rateLimitCandidates.slice(1));
  } else {
    skipped.push(...rateLimitCandidates);
  }

  return {
    selected,
    rateLimitCandidate,
    deferred: eligible.slice(1),
    skipped,
  };
}

/**
 * ページネーションを考慮して GitHub REST API から配列を全件取得する。
 * @param {string} endpoint
 * @returns {any[]}
 */
function fetchPaginatedArray(endpoint) {
  const pages = runGhJson(['api', '--paginate', '--slurp', endpoint]) ?? [];
  return Array.isArray(pages) ? pages.flat() : [];
}

/**
 * 指定ミリ秒だけ同期的に待機する。
 * @param {number} ms
 */
function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * PR に `@coderabbitai rate limit` を投稿し、CodeRabbit Bot の返信を短期ポーリングで取得する。
 * @param {string} repo
 * @param {number} number
 * @returns {{ status: 'available' | 'rate_limited', waitMinutes: number } | null}
 */
function checkRateLimitWithPolling(repo, number) {
  const sinceMs = Date.now() - 5000;
  console.log(`  Checking rate limit via ${repo} #${number}...`);
  let checkUrl = '';
  try {
    checkUrl = runGh([
      'pr',
      'comment',
      String(number),
      '--repo',
      repo,
      '--body',
      RATE_LIMIT_COMMAND_BODY,
    ]);
  } catch (error) {
    console.error(
      `  Error posting rate limit check on ${repo}#${number}: ${formatErrorFirstLine(error)}`,
    );
    return null;
  }

  if (checkUrl) {
    console.log(`  Rate limit check URL: ${checkUrl}`);
  }
  const commentIdMatch = checkUrl.match(/#issuecomment-(\d+)/);
  const postedCommentId = commentIdMatch ? Number(commentIdMatch[1]) : null;

  const deadlineMs = Date.now() + RATE_LIMIT_POLL_TIMEOUT_MS;
  while (Date.now() < deadlineMs) {
    sleepSync(RATE_LIMIT_POLL_INTERVAL_MS);
    try {
      const comments = fetchPaginatedArray(`repos/${repo}/issues/${number}/comments`);
      for (let i = comments.length - 1; i >= 0; i -= 1) {
        const c = comments[i];
        if (!isRateLimitQueryReply(c)) continue;
        if (postedCommentId !== null) {
          if (Number(c.id) <= postedCommentId) continue;
        } else if (parseTimestampMs(c.created_at) < sinceMs) {
          continue;
        }
        const parsed = parseCodeRabbitRateLimitBody(c.body);
        if (parsed) return parsed;
      }
    } catch (error) {
      console.error(
        `  Error polling rate limit reply on ${repo}#${number}: ${formatErrorFirstLine(error)}`,
      );
      return null;
    }
  }

  return null;
}

/**
 * GitHub API から PR の最新状態を取得し、リトライ可否を評価する。
 * @param {string} repo
 * @param {number} number
 * @param {{ nowMs?: number, cooldownMinutes: number, minCooldownMinutes: number, commitGraceMinutes: number }} options
 * @returns {ReturnType<typeof evaluatePrRetry>}
 */
function evaluatePrFromGitHub(
  repo,
  number,
  { nowMs, cooldownMinutes, minCooldownMinutes, commitGraceMinutes },
) {
  const prData =
    runGhJson([
      'pr',
      'view',
      String(number),
      '--repo',
      repo,
      '--json',
      'labels,commits',
    ]) ?? {};

  const labels = (prData.labels ?? []).map((l) => l.name);
  const latestCommitDate = prData.commits?.at(-1)?.committedDate ?? null;
  const comments = fetchPaginatedArray(`repos/${repo}/issues/${number}/comments`);
  const reviews = fetchPaginatedArray(`repos/${repo}/pulls/${number}/reviews`);
  const evaluationNowMs = nowMs ?? Date.now();

  return evaluatePrRetry({
    labels,
    latestCommitDate,
    comments,
    reviews,
    nowMs: evaluationNowMs,
    cooldownMinutes,
    minCooldownMinutes,
    commitGraceMinutes,
  });
}

/**
 * メイン処理
 */
export function main() {
  if (!process.env.GH_TOKEN) {
    console.error('Error: ORG_REVIEW_TRIGGER_PAT secret is not configured.');
    process.exit(1);
  }

  const parsedCooldown = Number(process.env.COOLDOWN_MINUTES);
  const cooldownMinutes =
    Number.isFinite(parsedCooldown) && parsedCooldown > 0
      ? parsedCooldown
      : DEFAULT_COOLDOWN_MINUTES;
  const parsedMinCooldown = Number(process.env.MIN_COOLDOWN_MINUTES);
  const minCooldownMinutes =
    Number.isFinite(parsedMinCooldown) && parsedMinCooldown > 0
      ? parsedMinCooldown
      : DEFAULT_MIN_COOLDOWN_MINUTES;
  const parsedGrace = Number(process.env.COMMIT_GRACE_MINUTES);
  const commitGraceMinutes =
    Number.isFinite(parsedGrace) && parsedGrace >= 0
      ? parsedGrace
      : DEFAULT_COMMIT_GRACE_MINUTES;
  const nowMs = Date.now();
  const runAtIso = new Date(nowMs).toISOString();

  /** @type {Array<{ repo: string, number: number, updatedAtMs: number }>} */
  const allCandidates = [];

  for (const owner of DEFAULT_OWNERS) {
    console.log('==================================================');
    console.log(
      `Searching open PRs with ${TARGET_LABELS.map((l) => `'${l}'`).join(', ')} in: ${owner}`,
    );
    console.log('==================================================');

    let prList = [];
    try {
      prList = searchTargetPrs(owner);
    } catch (error) {
      console.error(
        `  Error searching target PRs for ${owner}: ${formatErrorFirstLine(error)}`,
      );
      continue;
    }

    if (prList.length === 0) {
      console.log(`No target PRs found for ${owner}.`);
      continue;
    }

    console.log(
      `Found ${prList.length} candidate PR(s) for ${owner}: ${prList.map((p) => `${p.repo}#${p.number}`).join(', ')}`,
    );
    allCandidates.push(...prList);
  }

  allCandidates.sort(
    (a, b) =>
      a.updatedAtMs - b.updatedAtMs ||
      `${a.repo}#${a.number}`.localeCompare(`${b.repo}#${b.number}`),
  );

  const evaluatedPrs = [];
  const failedRepos = new Set();
  const externalRepoLatestAiMs = new Map();
  const externalRepoRateLimitStates = new Map();
  /** @type {Parameters<typeof buildSummaryMarkdown>[0]['records']} */
  const failedRecords = [];

  if (allCandidates.length > 0) {
    const candidateRepos = new Set(allCandidates.map((p) => p.repo));
    const candidateKeys = new Set(allCandidates.map((p) => `${p.repo}#${p.number}`));
    const candidateOwners = new Set(
      allCandidates.map((p) => p.repo.split('/')[0]).filter(Boolean),
    );
    const recentWindowMinutes = Math.max(cooldownMinutes, 120);
    const sinceIso = new Date(nowMs - recentWindowMinutes * 60 * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');

    for (const owner of candidateOwners) {
      let recentPrs = [];
      try {
        recentPrs = searchRecentPrs(owner, sinceIso);
      } catch (error) {
        console.error(
          `  Error searching recent PRs for ${owner}: ${formatErrorFirstLine(error)}`,
        );
        for (const repo of candidateRepos) {
          if (repo.startsWith(`${owner}/`)) {
            failedRepos.add(repo);
          }
        }
        continue;
      }

      for (const { repo, number } of recentPrs) {
        if (!candidateRepos.has(repo) || candidateKeys.has(`${repo}#${number}`)) {
          continue;
        }

        try {
          const comments = fetchPaginatedArray(`repos/${repo}/issues/${number}/comments`);
          const reviews = fetchPaginatedArray(`repos/${repo}/pulls/${number}/reviews`);
          const { latestAiMs } = extractLatestAiActivity({ comments, reviews });
          const prev = externalRepoLatestAiMs.get(repo) ?? 0;
          if (latestAiMs > prev) {
            externalRepoLatestAiMs.set(repo, latestAiMs);
          }
          const rlState = extractRateLimitState(comments);
          externalRepoRateLimitStates.set(
            repo,
            mergeRateLimitStates(externalRepoRateLimitStates.get(repo), rlState),
          );
        } catch (error) {
          console.error(
            `  Error checking recent non-target PR ${repo}#${number}: ${formatErrorFirstLine(error)}`,
          );
          failedRepos.add(repo);
        }
      }
    }
  }

  for (const { repo, number, updatedAtMs } of allCandidates) {
    console.log(`--- Checking ${repo} #${number} ---`);

    try {
      const result = evaluatePrFromGitHub(repo, number, {
        nowMs,
        cooldownMinutes,
        minCooldownMinutes,
        commitGraceMinutes,
      });

      const { diagnostics } = result;
      const elapsedStr =
        diagnostics.cooldownElapsedMin !== null
          ? `${diagnostics.cooldownElapsedMin}m ago`
          : 'n/a';
      console.log(`  Labels: ${diagnostics.labels.join(', ') || '(none)'}`);
      console.log(`  Latest commit: ${diagnostics.latestCommitIso}`);
      console.log(
        `  Latest AI activity: ${diagnostics.latestAiIso} (source: ${diagnostics.latestAiSource}, elapsed: ${elapsedStr})`,
      );

      evaluatedPrs.push({ repo, number, updatedAtMs, result });
    } catch (error) {
      const firstLine = formatErrorFirstLine(error);
      console.error(`  Error evaluating ${repo}#${number}: ${firstLine}`);
      failedRepos.add(repo);
      failedRecords.push({
        repo,
        number,
        action: 'Skipped',
        reason: `Evaluation failed: ${firstLine}`,
      });
    }
  }

  const { selected, rateLimitCandidate, deferred, skipped } = selectNextPrToTrigger({
    evaluatedPrs,
    failedRepos,
    externalRepoLatestAiMs,
    externalRepoRateLimitStates,
    nowMs,
    cooldownMinutes,
    minCooldownMinutes,
  });

  /** @type {Parameters<typeof buildSummaryMarkdown>[0]['records']} */
  const records = [...failedRecords];

  for (const item of skipped) {
    console.log(`  Decision (${item.repo}#${item.number}): ${item.reason}`);
    records.push({
      repo: item.repo,
      number: item.number,
      action: 'Skipped',
      ...item.result.diagnostics,
      reason: item.reason,
    });
  }

  let triggerTarget = selected;
  let triggerReasonOverride = null;

  if (!triggerTarget && rateLimitCandidate) {
    const { repo, number } = rateLimitCandidate;
    const rlResult = checkRateLimitWithPolling(repo, number);
    if (rlResult?.status === 'available') {
      let refreshedResult = null;
      let refreshSkipReason = null;
      try {
        refreshedResult = evaluatePrFromGitHub(repo, number, {
          cooldownMinutes,
          minCooldownMinutes,
          commitGraceMinutes,
        });
        if (!refreshedResult.shouldTrigger) {
          refreshSkipReason = refreshedResult.reason;
        }
      } catch (error) {
        console.error(
          `  Error refreshing PR state on ${repo}#${number}: ${formatErrorFirstLine(error)}`,
        );
        refreshSkipReason = `Skipping: Failed to re-verify PR eligibility after rate limit check (${formatErrorFirstLine(error)}).`;
      }

      if (refreshSkipReason) {
        console.log(`  Decision (${repo}#${number}): ${refreshSkipReason}`);
        records.push({
          repo,
          number,
          action: 'Skipped',
          ...(refreshedResult?.diagnostics ?? rateLimitCandidate.result.diagnostics),
          reason: refreshSkipReason,
        });
      } else {
        console.log(`  Rate limit check (${repo}#${number}): Reviews are available now.`);
        triggerTarget = {
          ...rateLimitCandidate,
          result: refreshedResult,
        };
        triggerReasonOverride = 'Rate limit check confirmed reviews are available now.';
      }
    } else {
      const skipReason =
        rlResult?.status === 'rate_limited'
          ? `Skipping: Rate limit check reported reset in ~${rlResult.waitMinutes}m.`
          : 'Skipping: Posted @coderabbitai rate limit check (awaiting reply on next run).';
      console.log(`  Decision (${repo}#${number}): ${skipReason}`);
      records.push({
        repo,
        number,
        action: 'Skipped',
        ...rateLimitCandidate.result.diagnostics,
        reason: skipReason,
      });
    }
  }

  if (triggerTarget) {
    const { repo, number, result } = triggerTarget;
    const reason = triggerReasonOverride ?? result.reason;
    if (reason !== 'Eligible for review retry.') {
      console.log(`  Note (${repo}#${number}): ${reason}`);
    }

    console.log(`  Triggering review for ${repo} #${number}...`);
    const commentUrl = runGh([
      'pr',
      'comment',
      String(number),
      '--repo',
      repo,
      '--body',
      TRIGGER_COMMENT_BODY,
    ]);
    if (commentUrl) {
      console.log(`  Comment URL: ${commentUrl}`);
    }

    console.log(
      `Successfully triggered review for ${repo} #${number}. Stopping further triggers to preserve rate limit.`,
    );
    records.push({
      repo,
      number,
      action: 'Triggered',
      ...result.diagnostics,
      reason,
      commentUrl,
    });
  } else if (!rateLimitCandidate) {
    console.log('No PRs were eligible for review retry in this run.');
  }

  for (const item of deferred) {
    records.push({
      repo: item.repo,
      number: item.number,
      action: 'Deferred',
      ...item.result.diagnostics,
      reason: 'Deferred to preserve 1-review-per-run rate limit.',
    });
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const markdown = buildSummaryMarkdown({
      runAtIso,
      cooldownMinutes,
      records,
    });
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown, 'utf8');
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}

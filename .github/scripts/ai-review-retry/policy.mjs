import {
  DEFAULT_AVAILABLE_VALIDITY_MINUTES,
  DEFAULT_COMMIT_GRACE_MINUTES,
  DEFAULT_COOLDOWN_MINUTES,
  DEFAULT_MIN_COOLDOWN_MINUTES,
  LABEL_CHANGES_REQUESTED,
  LABEL_SKIPPED,
  NON_RETRYABLE_CR_COMMENT_RULES,
  getLatestTimestampMs,
  parseTimestampMs,
} from './constants.mjs';
import {
  extractLatestAiActivity,
  extractRateLimitState,
  hasRecentOrPendingRateLimitCheck,
  isCodeRabbitAuthor,
  isRateLimitAvailableFresh,
  isRateLimitQueryReply,
  mergeRateLimitStates,
} from './coderabbit.mjs';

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
    (c) => isCodeRabbitAuthor(c.user?.login) && !isRateLimitQueryReply(c),
  );
  const crReviews = reviews.filter((r) => isCodeRabbitAuthor(r.user?.login));

  const lastCrReviewMs = getLatestTimestampMs(
    crReviews,
    (r) => r.submitted_at,
  );
  const { latestAiMs, latestAiSource } = extractLatestAiActivity({
    comments,
    reviews,
  });
  const rateLimitState = extractRateLimitState(comments);

  const cooldownElapsedMin =
    latestAiMs > 0 ? Math.floor((nowMs - latestAiMs) / 60000) : null;

  const diagnostics = {
    labels,
    latestCommitIso:
      latestCommitMs > 0 ? new Date(latestCommitMs).toISOString() : 'none',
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
        reason:
          'Skipping: No new commits pushed since last review/trigger (waiting for user changes).',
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
      reason:
        'Skipping: CodeRabbit review already exists for the latest commit (waiting for new commits).',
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
      if (
        crCommentsSinceLatestCommit.some((c) => rule.pattern.test(c.body ?? ''))
      ) {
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
    const repoRl = mergeRateLimitStates(
      repoRateLimitStates.get(item.repo),
      undefined,
    );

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

    if (
      !repoAvailable &&
      !repoResetPassed &&
      repoAiMs > 0 &&
      nowMs - repoAiMs < cooldownMs
    ) {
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

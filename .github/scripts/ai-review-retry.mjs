import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_COMMIT_GRACE_MINUTES,
  DEFAULT_COOLDOWN_MINUTES,
  DEFAULT_MIN_COOLDOWN_MINUTES,
  DEFAULT_OWNERS,
  TARGET_LABELS,
  TRIGGER_COMMENT_BODY,
  parseTimestampMs,
} from './ai-review-retry/constants.mjs';
import {
  extractLatestAiActivity,
  extractRateLimitState,
  mergeRateLimitStates,
  parseCodeRabbitRateLimitBody,
} from './ai-review-retry/coderabbit.mjs';
import {
  checkRateLimitWithPolling,
  evaluatePrFromGitHub,
  fetchPaginatedArray,
  formatErrorFirstLine,
  parseSearchIssuesPages,
  postPrComment,
  searchRecentPrs,
  searchTargetPrs,
} from './ai-review-retry/github.mjs';
import {
  evaluatePrRetry,
  selectNextPrToTrigger,
} from './ai-review-retry/policy.mjs';
import { buildSummaryMarkdown } from './ai-review-retry/summary.mjs';

export {
  buildSummaryMarkdown,
  evaluatePrRetry,
  extractLatestAiActivity,
  extractRateLimitState,
  parseCodeRabbitRateLimitBody,
  parseSearchIssuesPages,
  parseTimestampMs,
  selectNextPrToTrigger,
};

function parseEnvNumber(rawValue, fallback, allowZero = false) {
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed)) return fallback;
  return allowZero ? (parsed >= 0 ? parsed : fallback) : parsed > 0 ? parsed : fallback;
}

function loadConfigFromEnv() {
  return {
    cooldownMinutes: parseEnvNumber(
      process.env.COOLDOWN_MINUTES,
      DEFAULT_COOLDOWN_MINUTES,
    ),
    minCooldownMinutes: parseEnvNumber(
      process.env.MIN_COOLDOWN_MINUTES,
      DEFAULT_MIN_COOLDOWN_MINUTES,
    ),
    commitGraceMinutes: parseEnvNumber(
      process.env.COMMIT_GRACE_MINUTES,
      DEFAULT_COMMIT_GRACE_MINUTES,
      true,
    ),
  };
}

function collectCandidatePrs(owners) {
  /** @type {Array<{ repo: string, number: number, updatedAtMs: number }>} */
  const allCandidates = [];

  for (const owner of owners) {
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

  return allCandidates;
}

function collectExternalRepoState({ allCandidates, cooldownMinutes, nowMs }) {
  const failedRepos = new Set();
  const externalRepoLatestAiMs = new Map();
  const externalRepoRateLimitStates = new Map();

  if (allCandidates.length === 0) {
    return {
      failedRepos,
      externalRepoLatestAiMs,
      externalRepoRateLimitStates,
    };
  }

  const candidateRepos = new Set(allCandidates.map((p) => p.repo));
  const candidateKeys = new Set(
    allCandidates.map((p) => `${p.repo}#${p.number}`),
  );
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
        const comments = fetchPaginatedArray(
          `repos/${repo}/issues/${number}/comments`,
        );
        const reviews = fetchPaginatedArray(
          `repos/${repo}/pulls/${number}/reviews`,
        );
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

  return {
    failedRepos,
    externalRepoLatestAiMs,
    externalRepoRateLimitStates,
  };
}

function evaluateCandidatePrs(allCandidates, options, failedRepos) {
  const evaluatedPrs = [];
  /** @type {Parameters<typeof buildSummaryMarkdown>[0]['records']} */
  const failedRecords = [];

  for (const { repo, number, updatedAtMs } of allCandidates) {
    console.log(`--- Checking ${repo} #${number} ---`);

    try {
      const result = evaluatePrFromGitHub(repo, number, options);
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

  return { evaluatedPrs, failedRecords };
}

function resolveRateLimitCandidate({ rateLimitCandidate, options, records }) {
  const { repo, number } = rateLimitCandidate;
  const rlResult = checkRateLimitWithPolling(repo, number);

  if (rlResult?.status !== 'available') {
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
    return { triggerTarget: null, triggerReasonOverride: null };
  }

  let refreshedResult = null;
  let refreshSkipReason = null;
  try {
    refreshedResult = evaluatePrFromGitHub(repo, number, {
      cooldownMinutes: options.cooldownMinutes,
      minCooldownMinutes: options.minCooldownMinutes,
      commitGraceMinutes: options.commitGraceMinutes,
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
    return { triggerTarget: null, triggerReasonOverride: null };
  }

  console.log(`  Rate limit check (${repo}#${number}): Reviews are available now.`);
  return {
    triggerTarget: {
      ...rateLimitCandidate,
      result: refreshedResult,
    },
    triggerReasonOverride: 'Rate limit check confirmed reviews are available now.',
  };
}

function executeReviewTrigger({
  triggerTarget,
  triggerReasonOverride,
  records,
}) {
  const { repo, number, result } = triggerTarget;
  const reason = triggerReasonOverride ?? result.reason;
  if (reason !== 'Eligible for review retry.') {
    console.log(`  Note (${repo}#${number}): ${reason}`);
  }

  console.log(`  Triggering review for ${repo} #${number}...`);
  const commentUrl = postPrComment(repo, number, TRIGGER_COMMENT_BODY);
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
}

function writeStepSummary({ runAtIso, cooldownMinutes, records }) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const markdown = buildSummaryMarkdown({
    runAtIso,
    cooldownMinutes,
    records,
  });
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown, 'utf8');
}

/**
 * メイン処理
 */
export function main() {
  if (!process.env.GH_TOKEN) {
    console.error('Error: ORG_REVIEW_TRIGGER_PAT secret is not configured.');
    process.exit(1);
  }

  const { cooldownMinutes, minCooldownMinutes, commitGraceMinutes } =
    loadConfigFromEnv();
  const nowMs = Date.now();
  const runAtIso = new Date(nowMs).toISOString();

  const allCandidates = collectCandidatePrs(DEFAULT_OWNERS);
  const { failedRepos, externalRepoLatestAiMs, externalRepoRateLimitStates } =
    collectExternalRepoState({ allCandidates, cooldownMinutes, nowMs });

  const { evaluatedPrs, failedRecords } = evaluateCandidatePrs(
    allCandidates,
    { nowMs, cooldownMinutes, minCooldownMinutes, commitGraceMinutes },
    failedRepos,
  );

  const { selected, rateLimitCandidate, deferred, skipped } =
    selectNextPrToTrigger({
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
    ({ triggerTarget, triggerReasonOverride } = resolveRateLimitCandidate({
      rateLimitCandidate,
      options: { cooldownMinutes, minCooldownMinutes, commitGraceMinutes },
      records,
    }));
  }

  if (triggerTarget) {
    executeReviewTrigger({ triggerTarget, triggerReasonOverride, records });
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

  writeStepSummary({ runAtIso, cooldownMinutes, records });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}

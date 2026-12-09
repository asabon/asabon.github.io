import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSummaryMarkdown,
  evaluatePrRetry,
  extractLatestAiActivity,
  extractRateLimitState,
  parseCodeRabbitRateLimitBody,
  parseSearchIssuesPages,
  parseTimestampMs,
  selectNextPrToTrigger,
} from './ai-review-retry.mjs';

const MIN = 60 * 1000;
const BASE_TIME = Date.parse('2026-11-18T06:00:00Z');

function isoAt(offsetMin) {
  return new Date(BASE_TIME + offsetMin * MIN).toISOString();
}

test('parseTimestampMs handles valid, null, and invalid inputs', () => {
  assert.equal(parseTimestampMs('2026-11-18T06:00:00Z'), BASE_TIME);
  assert.equal(parseTimestampMs(null), 0);
  assert.equal(parseTimestampMs(undefined), 0);
  assert.equal(parseTimestampMs('invalid-date'), 0);
});

test('triggers when ai: skipped has no prior AI activity', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments: [],
    reviews: [],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, true);
  assert.equal(result.diagnostics.latestAiSource, 'none');
  assert.equal(result.diagnostics.cooldownElapsedMin, null);
});

test('skips when last AI activity is within cooldown window', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments: [
      {
        user: { login: 'asabon' },
        body: '@coderabbitai review',
        created_at: isoAt(-30),
      },
    ],
    reviews: [],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
  });
  assert.equal(result.shouldTrigger, false);
  assert.match(result.reason, /30m ago/);
  assert.equal(result.diagnostics.latestAiSource, 'trigger');
  assert.equal(result.diagnostics.cooldownElapsedMin, 30);
});

test('triggers when ai: skipped (rate limited) has passed cooldown', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments: [
      {
        user: { login: 'coderabbitai[bot]' },
        body: 'Review skipped due to rate limit.',
        created_at: isoAt(-60),
      },
    ],
    reviews: [],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, true);
  assert.equal(result.diagnostics.latestAiSource, 'cr_comment');
  assert.equal(result.diagnostics.cooldownElapsedMin, 60);
});

test('failsafe skips when ai: skipped has "Already reviewed" and no new commits', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments: [
      {
        user: { login: 'coderabbitai' },
        body: 'Already reviewed the last commit. Use `@coderabbitai full review` to rerun.',
        created_at: isoAt(-60),
      },
    ],
    reviews: [],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, false);
  assert.match(result.reason, /already reviewed the last commit/i);
});

test('triggers when "Already reviewed" is followed by a newer commit and cooldown passed', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-60),
    comments: [
      {
        user: { login: 'coderabbitai' },
        body: 'Already reviewed the last commit.',
        created_at: isoAt(-90),
      },
    ],
    reviews: [],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, true);
});

test('failsafe skips when ai: skipped has a CodeRabbit review after latest commit', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-180),
    comments: [
      {
        user: { login: 'coderabbitai' },
        body: 'Review finished.',
        created_at: isoAt(-175),
      },
    ],
    reviews: [
      {
        user: { login: 'coderabbitai' },
        submitted_at: isoAt(-170),
      },
    ],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, false);
  assert.match(result.reason, /CodeRabbit review already exists/);
  assert.equal(result.diagnostics.latestAiSource, 'cr_review');
});

test('triggers when ai: skipped has an older CodeRabbit review followed by a newer commit', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-60),
    comments: [],
    reviews: [
      {
        user: { login: 'coderabbitai' },
        submitted_at: isoAt(-120),
      },
    ],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, true);
});

test('skips ai: changes-requested when no new commits pushed after review', () => {
  const result = evaluatePrRetry({
    labels: ['ai: changes-requested'],
    latestCommitDate: isoAt(-120),
    comments: [],
    reviews: [
      {
        user: { login: 'coderabbitai' },
        submitted_at: isoAt(-90),
      },
    ],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, false);
  assert.match(result.reason, /No new commits pushed/);
  assert.equal(result.diagnostics.latestAiSource, 'cr_review');
});

test('skips ai: changes-requested with new commit if still in cooldown', () => {
  const result = evaluatePrRetry({
    labels: ['ai: changes-requested'],
    latestCommitDate: isoAt(-20),
    comments: [],
    reviews: [
      {
        user: { login: 'coderabbitai' },
        submitted_at: isoAt(-40),
      },
    ],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
  });
  assert.equal(result.shouldTrigger, false);
  assert.match(result.reason, /40m ago/);
});

test('triggers ai: changes-requested when new commit exists and cooldown passed', () => {
  const result = evaluatePrRetry({
    labels: ['ai: changes-requested'],
    latestCommitDate: isoAt(-30),
    comments: [],
    reviews: [
      {
        user: { login: 'coderabbitai' },
        submitted_at: isoAt(-90),
      },
    ],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, true);
  assert.match(result.reason, /Detected new commit/);
});

test('skips ai: not-reviewed when latest commit is within commit grace period', () => {
  const result = evaluatePrRetry({
    labels: ['ai: not-reviewed'],
    latestCommitDate: isoAt(-3),
    comments: [],
    reviews: [
      {
        user: { login: 'coderabbitai' },
        submitted_at: isoAt(-120),
      },
    ],
    nowMs: BASE_TIME,
    commitGraceMinutes: 10,
  });
  assert.equal(result.shouldTrigger, false);
  assert.match(result.reason, /Latest commit was only 3m ago/);
});

test('triggers ai: not-reviewed when commit grace period and cooldown passed', () => {
  const result = evaluatePrRetry({
    labels: ['ai: not-reviewed'],
    latestCommitDate: isoAt(-20),
    comments: [],
    reviews: [
      {
        user: { login: 'coderabbitai' },
        submitted_at: isoAt(-120),
      },
    ],
    nowMs: BASE_TIME,
    commitGraceMinutes: 10,
  });
  assert.equal(result.shouldTrigger, true);
});

test('skips ai: not-reviewed if CodeRabbit review already exists after latest commit', () => {
  const result = evaluatePrRetry({
    labels: ['ai: not-reviewed'],
    latestCommitDate: isoAt(-60),
    comments: [],
    reviews: [
      {
        user: { login: 'coderabbitai' },
        submitted_at: isoAt(-30),
      },
    ],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, false);
  assert.match(result.reason, /CodeRabbit review already exists/);
});

test('failsafe skips when CodeRabbit skipped due to bot without an assigned review seat', () => {
  const result = evaluatePrRetry({
    labels: ['ai: not-reviewed'],
    latestCommitDate: isoAt(-180),
    comments: [
      {
        user: { login: 'coderabbitai[bot]' },
        body: 'This PR was authored by a bot without an assigned CodeRabbit review seat.',
        created_at: isoAt(-175),
      },
      {
        user: { login: 'asabon' },
        body: '@coderabbitai review',
        created_at: isoAt(-120),
      },
      {
        user: { login: 'coderabbitai[bot]' },
        body: 'Review skipped.\n\n> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits.',
        created_at: isoAt(-119),
      },
    ],
    reviews: [],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, false);
  assert.match(result.reason, /without an assigned CodeRabbit review seat/i);
});

test('failsafe skips when CodeRabbit replies "Action not completed" with "Review skipped."', () => {
  const result = evaluatePrRetry({
    labels: ['ai: not-reviewed'],
    latestCommitDate: isoAt(-120),
    comments: [
      {
        user: { login: 'coderabbitai[bot]' },
        body: '<details>\n<summary>Action not completed</summary>\n<dl>\n<dd>\n<br>\n\nReview skipped.\n\n> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits. This command is applicable only when automatic reviews are paused.\n\n</dd>\n</dl>\n</details>',
        created_at: isoAt(-60),
      },
    ],
    reviews: [],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, false);
  assert.match(result.reason, /already reviewed the last commit/i);
});

test('triggers when CodeRabbit replies "Review rate limited." with incremental review note after cooldown', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments: [
      {
        user: { login: 'coderabbitai[bot]' },
        body: '<details>\n<summary>Action not completed</summary>\n<dl>\n<dd>\n<br>\n\nReview rate limited.\n\n> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits. This command is applicable only when automatic reviews are paused.\n\n</dd>\n</dl>\n</details>',
        created_at: isoAt(-60),
      },
    ],
    reviews: [],
    nowMs: BASE_TIME,
  });
  assert.equal(result.shouldTrigger, true);
  assert.equal(result.diagnostics.latestAiSource, 'cr_comment');
});

test('buildSummaryMarkdown formats empty and populated records cleanly', () => {
  const emptyMd = buildSummaryMarkdown({
    runAtIso: '2026-11-20T06:00:00.000Z',
    cooldownMinutes: 55,
    records: [],
  });
  assert.match(emptyMd, /Candidate PRs found\*\*: `0`/);
  assert.match(emptyMd, /No target PRs were found/);

  const populatedMd = buildSummaryMarkdown({
    runAtIso: '2026-11-20T06:00:00.000Z',
    cooldownMinutes: 55,
    records: [
      {
        repo: 'asabon/vajra',
        number: 6,
        action: 'Skipped',
        labels: ['ai: changes-requested'],
        latestCommitIso: '2026-11-19T00:00:00.000Z',
        latestAiIso: '2026-11-19T01:00:00.000Z',
        latestAiSource: 'cr_review',
        cooldownElapsedMin: 1800,
        reason: 'Skipping: No new commits pushed.',
      },
      {
        repo: 'asabon/agq-hud',
        number: 10,
        action: 'Triggered',
        labels: ['ai: skipped'],
        latestCommitIso: '2026-11-20T04:00:00.000Z',
        latestAiIso: 'none',
        latestAiSource: 'none',
        cooldownElapsedMin: null,
        reason: 'Eligible for review retry.',
        commentUrl: 'https://github.com/asabon/agq-hud/pull/10#issuecomment-1',
      },
      {
        repo: 'asabon/other',
        number: 2,
        action: 'Deferred',
        reason: 'Deferred to preserve 1-review-per-hour rate limit.',
      },
    ],
  });

  assert.match(populatedMd, /\[asabon\/vajra#6\]/);
  assert.match(populatedMd, /\[Triggered\]\(https:\/\/github\.com\/asabon\/agq-hud\/pull\/10#issuecomment-1\)/);
  assert.match(populatedMd, /\| Deferred \|/);
});

test('selectNextPrToTrigger enforces repo-level cooldown and picks another repo', () => {
  const repo1Pr1 = {
    repo: 'asabon/repo-1',
    number: 1,
    updatedAtMs: BASE_TIME - 100 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: changes-requested'],
      latestCommitDate: isoAt(-120),
      comments: [],
      reviews: [{ user: { login: 'coderabbitai[bot]' }, submitted_at: isoAt(-20) }],
      nowMs: BASE_TIME,
    }),
  };
  const repo1Pr2 = {
    repo: 'asabon/repo-1',
    number: 2,
    updatedAtMs: BASE_TIME - 90 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: not-reviewed'],
      latestCommitDate: isoAt(-90),
      comments: [],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };
  const repo2Pr1 = {
    repo: 'asabon/repo-2',
    number: 1,
    updatedAtMs: BASE_TIME - 80 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: skipped'],
      latestCommitDate: isoAt(-120),
      comments: [
        {
          user: { login: 'coderabbitai[bot]' },
          body: 'Review rate limited.',
          created_at: isoAt(-60),
        },
      ],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };

  const { selected, deferred, skipped } = selectNextPrToTrigger({
    evaluatedPrs: [repo1Pr1, repo1Pr2, repo2Pr1],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
  });

  assert.equal(selected?.repo, 'asabon/repo-2');
  assert.equal(selected?.number, 1);
  assert.equal(deferred.length, 0);
  assert.equal(skipped.length, 2);
  assert.match(
    skipped.find((s) => s.number === 2)?.reason ?? '',
    /Another PR in asabon\/repo-1 had AI activity 20m ago/,
  );
});

test('selectNextPrToTrigger prioritizes repo/PR waiting longest to prevent starvation', () => {
  const repo1 = {
    repo: 'asabon/a-repo',
    number: 1,
    updatedAtMs: BASE_TIME - 60 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: skipped'],
      latestCommitDate: isoAt(-120),
      comments: [
        {
          user: { login: 'coderabbitai[bot]' },
          body: 'Review rate limited.',
          created_at: isoAt(-60),
        },
      ],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };
  const repo2 = {
    repo: 'asabon/z-repo',
    number: 1,
    updatedAtMs: BASE_TIME - 120 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: skipped'],
      latestCommitDate: isoAt(-180),
      comments: [
        {
          user: { login: 'coderabbitai[bot]' },
          body: 'Review rate limited.',
          created_at: isoAt(-120),
        },
      ],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };

  const { selected, deferred } = selectNextPrToTrigger({
    evaluatedPrs: [repo1, repo2],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
  });

  assert.equal(selected?.repo, 'asabon/z-repo');
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0].repo, 'asabon/a-repo');
});

test('selectNextPrToTrigger returns null when only repo in cooldown has another PR', () => {
  const repo1Pr1 = {
    repo: 'asabon/repo-1',
    number: 1,
    updatedAtMs: BASE_TIME - 20 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: changes-requested'],
      latestCommitDate: isoAt(-60),
      comments: [{ user: { login: 'asabon' }, body: '@coderabbitai review', created_at: isoAt(-20) }],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };
  const repo1Pr2 = {
    repo: 'asabon/repo-1',
    number: 2,
    updatedAtMs: BASE_TIME - 120 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: not-reviewed'],
      latestCommitDate: isoAt(-120),
      comments: [],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };

  const { selected, rateLimitCandidate, deferred, skipped } = selectNextPrToTrigger({
    evaluatedPrs: [repo1Pr1, repo1Pr2],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
  });

  assert.equal(selected, null);
  assert.equal(rateLimitCandidate?.number, 2);
  assert.equal(deferred.length, 0);
  assert.equal(skipped.length, 1);
});

test('selectNextPrToTrigger excludes repositories in failedRepos while keeping healthy repos', () => {
  const repo1Pr2 = {
    repo: 'asabon/repo-1',
    number: 2,
    updatedAtMs: BASE_TIME - 120 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: not-reviewed'],
      latestCommitDate: isoAt(-120),
      comments: [],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };
  const repo2Pr1 = {
    repo: 'asabon/repo-2',
    number: 1,
    updatedAtMs: BASE_TIME - 60 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: not-reviewed'],
      latestCommitDate: isoAt(-60),
      comments: [],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };

  const { selected, deferred, skipped } = selectNextPrToTrigger({
    evaluatedPrs: [repo1Pr2, repo2Pr1],
    failedRepos: new Set(['asabon/repo-1']),
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
  });

  assert.equal(selected?.repo, 'asabon/repo-2');
  assert.equal(deferred.length, 0);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reason, /evaluation failed in asabon\/repo-1/);
});

test('selectNextPrToTrigger respects externalRepoLatestAiMs from non-target sibling PRs', () => {
  const repo1Pr2 = {
    repo: 'asabon/repo-1',
    number: 2,
    updatedAtMs: BASE_TIME - 120 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: not-reviewed'],
      latestCommitDate: isoAt(-120),
      comments: [],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };
  const repo2Pr1 = {
    repo: 'asabon/repo-2',
    number: 1,
    updatedAtMs: BASE_TIME - 60 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: not-reviewed'],
      latestCommitDate: isoAt(-60),
      comments: [],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };

  const externalRepoLatestAiMs = new Map([
    ['asabon/repo-1', BASE_TIME - 15 * MIN],
  ]);

  const { selected, deferred, skipped } = selectNextPrToTrigger({
    evaluatedPrs: [repo1Pr2, repo2Pr1],
    externalRepoLatestAiMs,
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
  });

  assert.equal(selected?.repo, 'asabon/repo-2');
  assert.equal(deferred.length, 0);
  assert.equal(skipped.length, 1);
  assert.match(
    skipped[0].reason,
    /Another PR in asabon\/repo-1 had AI activity 15m ago/,
  );
});

test('parseSearchIssuesPages throws when incomplete_results is true', () => {
  assert.throws(
    () =>
      parseSearchIssuesPages([
        { incomplete_results: false, items: [] },
        { incomplete_results: true, items: [] },
      ]),
    /incomplete_results: true/,
  );
});

test('parseCodeRabbitRateLimitBody parses available and rate-limited replies', () => {
  assert.deepEqual(
    parseCodeRabbitRateLimitBody(
      'Your [plan](https://docs.coderabbit.ai/management/plans) includes PR reviews subject to [rate limits](https://docs.coderabbit.ai/management/plans#rate-limits). Reviews are available now.',
    ),
    { status: 'available', waitMinutes: 0 },
  );
  assert.deepEqual(
    parseCodeRabbitRateLimitBody(
      'Your [plan](https://docs.coderabbit.ai/management/plans) includes PR reviews subject to [rate limits](https://docs.coderabbit.ai/management/plans#rate-limits). More reviews will be available in 42 minutes.',
    ),
    { status: 'rate_limited', waitMinutes: 42 },
  );
  assert.deepEqual(
    parseCodeRabbitRateLimitBody(
      'Review rate limited. More included reviews will be available in 47 minutes.',
    ),
    { status: 'rate_limited', waitMinutes: 47 },
  );
  assert.deepEqual(
    parseCodeRabbitRateLimitBody('More reviews will be available in 1 hour and 5 minutes.'),
    { status: 'rate_limited', waitMinutes: 65 },
  );
  assert.deepEqual(
    parseCodeRabbitRateLimitBody('More reviews will be available in 30 seconds.'),
    { status: 'rate_limited', waitMinutes: 1 },
  );
  assert.equal(parseCodeRabbitRateLimitBody('Review finished.'), null);
});

test('extractLatestAiActivity ignores @coderabbitai rate limit queries and replies', () => {
  const result = extractLatestAiActivity({
    comments: [
      {
        user: { login: 'asabon' },
        body: '@coderabbitai review',
        created_at: isoAt(-40),
      },
      {
        user: { login: 'asabon' },
        body: '@coderabbitai rate limit',
        created_at: isoAt(-10),
      },
      {
        user: { login: 'coderabbitai[bot]' },
        body: 'Your [plan](https://docs.coderabbit.ai/management/plans) includes PR reviews subject to [rate limits](https://docs.coderabbit.ai/management/plans#rate-limits). Reviews are available now.',
        created_at: isoAt(-9),
      },
    ],
    reviews: [],
  });

  assert.equal(result.latestAiSource, 'trigger');
  assert.equal(result.latestAiMs, BASE_TIME - 40 * MIN);
});

test('evaluatePrRetry requests rate limit check between minCooldown and cooldown', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments: [
      {
        user: { login: 'asabon' },
        body: '@coderabbitai review',
        created_at: isoAt(-20),
      },
    ],
    reviews: [],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
    minCooldownMinutes: 12,
  });

  assert.equal(result.shouldTrigger, false);
  assert.equal(result.needsRateLimitCheck, true);
});

test('evaluatePrRetry avoids duplicate rate limit check within minCooldown', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments: [
      {
        user: { login: 'asabon' },
        body: '@coderabbitai review',
        created_at: isoAt(-20),
      },
      {
        user: { login: 'asabon' },
        body: '@coderabbitai rate limit',
        created_at: isoAt(-5),
      },
    ],
    reviews: [],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
    minCooldownMinutes: 12,
  });

  assert.equal(result.shouldTrigger, false);
  assert.equal(result.needsRateLimitCheck, false);
});

test('evaluatePrRetry skips without rate limit check before resetAtMs and triggers after resetAtMs', () => {
  const comments = [
    {
      user: { login: 'coderabbitai[bot]' },
      body: 'Review rate limited. More included reviews will be available in 20 minutes.',
      created_at: isoAt(-18),
    },
  ];

  const beforeReset = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments,
    reviews: [],
    nowMs: BASE_TIME,
  });
  assert.equal(beforeReset.shouldTrigger, false);
  assert.equal(beforeReset.needsRateLimitCheck, false);
  assert.match(beforeReset.reason, /Rate limit active \(reset in ~3m\)/);

  const afterReset = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments,
    reviews: [],
    nowMs: BASE_TIME + 4 * MIN,
  });
  assert.equal(afterReset.shouldTrigger, true);
});

test('evaluatePrRetry triggers immediately when rate limit reply reports available now', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments: [
      {
        user: { login: 'asabon' },
        body: '@coderabbitai review',
        created_at: isoAt(-20),
      },
      {
        user: { login: 'coderabbitai[bot]' },
        body: 'Your [plan](https://docs.coderabbit.ai/management/plans) includes PR reviews subject to [rate limits](https://docs.coderabbit.ai/management/plans#rate-limits). Reviews are available now.',
        created_at: isoAt(-1),
      },
    ],
    reviews: [],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
    minCooldownMinutes: 12,
  });

  assert.equal(result.shouldTrigger, true);
});

test('selectNextPrToTrigger respects externalRepoRateLimitStates for active limit and available status', () => {
  const repo1Pr2 = {
    repo: 'asabon/repo-1',
    number: 2,
    updatedAtMs: BASE_TIME - 120 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: not-reviewed'],
      latestCommitDate: isoAt(-120),
      comments: [],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };

  const limitedSelection = selectNextPrToTrigger({
    evaluatedPrs: [repo1Pr2],
    externalRepoLatestAiMs: new Map([['asabon/repo-1', BASE_TIME - 20 * MIN]]),
    externalRepoRateLimitStates: new Map([
      [
        'asabon/repo-1',
        extractRateLimitState([
          {
            user: { login: 'coderabbitai[bot]' },
            body: 'Review rate limited. More included reviews will be available in 30 minutes.',
            created_at: isoAt(-20),
          },
        ]),
      ],
    ]),
    nowMs: BASE_TIME,
  });
  assert.equal(limitedSelection.selected, null);
  assert.equal(limitedSelection.rateLimitCandidate, null);
  assert.match(limitedSelection.skipped[0].reason, /Rate limit active in asabon\/repo-1/);

  const availableSelection = selectNextPrToTrigger({
    evaluatedPrs: [repo1Pr2],
    externalRepoLatestAiMs: new Map([['asabon/repo-1', BASE_TIME - 20 * MIN]]),
    externalRepoRateLimitStates: new Map([
      [
        'asabon/repo-1',
        extractRateLimitState([
          {
            user: { login: 'coderabbitai[bot]' },
            body: 'Your [plan](https://docs.coderabbit.ai/management/plans) includes PR reviews subject to [rate limits](https://docs.coderabbit.ai/management/plans#rate-limits). Reviews are available now.',
            created_at: isoAt(-1),
          },
        ]),
      ],
    ]),
    nowMs: BASE_TIME,
  });
  assert.equal(availableSelection.selected?.repo, 'asabon/repo-1');
  assert.equal(availableSelection.rateLimitCandidate, null);
});

test('evaluatePrRetry and selectNextPrToTrigger block active rate limit even when latestAiMs is 0', () => {
  const comments = [
    {
      user: { login: 'asabon' },
      body: '@coderabbitai rate limit',
      created_at: isoAt(-2),
    },
    {
      user: { login: 'coderabbitai[bot]' },
      body: 'Your [plan](https://docs.coderabbit.ai/management/plans) includes PR reviews subject to [rate limits](https://docs.coderabbit.ai/management/plans#rate-limits). More reviews will be available in 30 minutes.',
      created_at: isoAt(-1),
    },
  ];

  const prEval = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments,
    reviews: [],
    nowMs: BASE_TIME,
  });
  assert.equal(prEval.diagnostics.latestAiMs, 0);
  assert.equal(prEval.shouldTrigger, false);
  assert.match(prEval.reason, /Rate limit active/);

  const cleanPr = {
    repo: 'asabon/repo-1',
    number: 2,
    updatedAtMs: BASE_TIME - 120 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: not-reviewed'],
      latestCommitDate: isoAt(-120),
      comments: [],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };

  const repoSelection = selectNextPrToTrigger({
    evaluatedPrs: [cleanPr],
    externalRepoRateLimitStates: new Map([
      ['asabon/repo-1', extractRateLimitState(comments)],
    ]),
    nowMs: BASE_TIME,
  });
  assert.equal(repoSelection.selected, null);
  assert.equal(repoSelection.rateLimitCandidate, null);
  assert.match(repoSelection.skipped[0].reason, /Rate limit active in asabon\/repo-1/);
});

test('selectNextPrToTrigger promotes cooldown-only skipped PR when sibling confirms availability', () => {
  const targetPr = {
    repo: 'asabon/repo-1',
    number: 1,
    updatedAtMs: BASE_TIME - 120 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: skipped'],
      latestCommitDate: isoAt(-120),
      comments: [
        {
          user: { login: 'asabon' },
          body: '@coderabbitai review',
          created_at: isoAt(-20),
        },
      ],
      reviews: [],
      nowMs: BASE_TIME,
      cooldownMinutes: 55,
      minCooldownMinutes: 12,
    }),
  };
  assert.equal(targetPr.result.shouldTrigger, false);
  assert.equal(targetPr.result.cooldownOnlySkip, true);

  const selection = selectNextPrToTrigger({
    evaluatedPrs: [targetPr],
    externalRepoRateLimitStates: new Map([
      [
        'asabon/repo-1',
        extractRateLimitState([
          {
            user: { login: 'asabon' },
            body: '@coderabbitai rate limit',
            created_at: isoAt(-2),
          },
          {
            user: { login: 'coderabbitai[bot]' },
            body: 'Your [plan](https://docs.coderabbit.ai/management/plans) includes PR reviews subject to [rate limits](https://docs.coderabbit.ai/management/plans#rate-limits). Reviews are available now.',
            created_at: isoAt(-1),
          },
        ]),
      ],
    ]),
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
    minCooldownMinutes: 12,
  });

  assert.equal(selection.selected?.number, 1);
  assert.equal(selection.rateLimitCandidate, null);
});

test('selectNextPrToTrigger overrides stale local rate-limit reason when repoRecentlyChecked waits', () => {
  const targetPr = {
    repo: 'asabon/repo-1',
    number: 1,
    updatedAtMs: BASE_TIME - 120 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: skipped'],
      latestCommitDate: isoAt(-120),
      comments: [
        {
          user: { login: 'coderabbitai[bot]' },
          body: 'Review rate limited. More included reviews will be available in 40 minutes.',
          created_at: isoAt(-30),
        },
      ],
      reviews: [],
      nowMs: BASE_TIME,
      cooldownMinutes: 55,
      minCooldownMinutes: 12,
    }),
  };
  assert.match(targetPr.result.reason, /Rate limit active/);

  const selection = selectNextPrToTrigger({
    evaluatedPrs: [targetPr],
    externalRepoRateLimitStates: new Map([
      [
        'asabon/repo-1',
        extractRateLimitState([
          {
            user: { login: 'coderabbitai[bot]' },
            body: 'Your [plan](https://docs.coderabbit.ai/management/plans) includes PR reviews subject to [rate limits](https://docs.coderabbit.ai/management/plans#rate-limits). Reviews are available now.',
            created_at: isoAt(-20),
          },
          {
            user: { login: 'asabon' },
            body: '@coderabbitai rate limit',
            created_at: isoAt(-2),
          },
        ]),
      ],
    ]),
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
    minCooldownMinutes: 12,
  });

  assert.equal(selection.selected, null);
  assert.equal(selection.rateLimitCandidate, null);
  assert.match(selection.skipped[0].reason, /Waiting for recent rate limit check/);
});

test('evaluatePrRetry blocks trigger when CodeRabbit review arrived alongside available reply', () => {
  const result = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments: [
      {
        user: { login: 'asabon' },
        body: '@coderabbitai review',
        created_at: isoAt(-30),
      },
      {
        user: { login: 'coderabbitai[bot]' },
        body: 'Your [plan](https://docs.coderabbit.ai/management/plans) includes PR reviews subject to [rate limits](https://docs.coderabbit.ai/management/plans#rate-limits). Reviews are available now.',
        created_at: isoAt(-1),
      },
    ],
    reviews: [
      {
        user: { login: 'coderabbitai[bot]' },
        submitted_at: isoAt(-1),
      },
    ],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
    minCooldownMinutes: 12,
  });

  assert.equal(result.shouldTrigger, false);
  assert.match(result.reason, /CodeRabbit review already exists/);
});

test('evaluatePrRetry and selectNextPrToTrigger suppress redundant check while rate limit reply is pending', () => {
  const comments = [
    {
      user: { login: 'asabon' },
      body: '@coderabbitai review',
      created_at: isoAt(-30),
    },
    {
      user: { login: 'asabon' },
      body: '@coderabbitai rate limit',
      created_at: isoAt(-15),
    },
  ];

  const prEval = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments,
    reviews: [],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
    minCooldownMinutes: 12,
  });
  assert.equal(prEval.shouldTrigger, false);
  assert.equal(prEval.needsRateLimitCheck, false);

  const selection = selectNextPrToTrigger({
    evaluatedPrs: [
      {
        repo: 'asabon/repo-1',
        number: 1,
        updatedAtMs: BASE_TIME - 120 * MIN,
        result: prEval,
      },
    ],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
    minCooldownMinutes: 12,
  });
  assert.equal(selection.selected, null);
  assert.equal(selection.rateLimitCandidate, null);
  assert.match(selection.skipped[0].reason, /Waiting for recent rate limit check/);
});

test('evaluatePrRetry and selectNextPrToTrigger honor available reply across 15m run interval', () => {
  const comments = [
    {
      user: { login: 'asabon' },
      body: '@coderabbitai review',
      created_at: isoAt(-35),
    },
    {
      user: { login: 'asabon' },
      body: '@coderabbitai rate limit',
      created_at: isoAt(-15),
    },
    {
      user: { login: 'coderabbitai[bot]' },
      body: 'Your [plan](https://docs.coderabbit.ai/management/plans) includes PR reviews subject to [rate limits](https://docs.coderabbit.ai/management/plans#rate-limits). Reviews are available now.',
      created_at: isoAt(-14),
    },
  ];

  const prEval = evaluatePrRetry({
    labels: ['ai: skipped'],
    latestCommitDate: isoAt(-120),
    comments,
    reviews: [],
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
    minCooldownMinutes: 12,
  });
  assert.equal(prEval.shouldTrigger, true);

  const siblingPr = {
    repo: 'asabon/repo-1',
    number: 2,
    updatedAtMs: BASE_TIME - 120 * MIN,
    result: evaluatePrRetry({
      labels: ['ai: not-reviewed'],
      latestCommitDate: isoAt(-120),
      comments: [],
      reviews: [],
      nowMs: BASE_TIME,
    }),
  };

  const selection = selectNextPrToTrigger({
    evaluatedPrs: [siblingPr],
    externalRepoLatestAiMs: new Map([['asabon/repo-1', BASE_TIME - 35 * MIN]]),
    externalRepoRateLimitStates: new Map([
      ['asabon/repo-1', extractRateLimitState(comments)],
    ]),
    nowMs: BASE_TIME,
    cooldownMinutes: 55,
    minCooldownMinutes: 12,
  });
  assert.equal(selection.selected?.number, 2);
  assert.equal(selection.rateLimitCandidate, null);
});

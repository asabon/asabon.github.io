import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSummaryMarkdown } from './summary.mjs';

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
  assert.match(
    populatedMd,
    /\[Triggered\]\(https:\/\/github\.com\/asabon\/agq-hud\/pull\/10#issuecomment-1\)/,
  );
  assert.match(populatedMd, /\| Deferred \|/);
});

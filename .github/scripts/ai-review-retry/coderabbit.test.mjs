import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTimestampMs } from './constants.mjs';
import {
  extractLatestAiActivity,
  parseCodeRabbitRateLimitBody,
} from './coderabbit.mjs';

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

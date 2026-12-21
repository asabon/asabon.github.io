import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTargetPrsSearchQuery, parseSearchIssuesPages } from './github.mjs';

test('buildTargetPrsSearchQuery excludes dependabot PRs', () => {
  const query = buildTargetPrsSearchQuery('asabon');
  assert.match(query, /\bis:open is:pr is:public user:asabon\b/);
  assert.match(query, /-author:app\/dependabot\b/);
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

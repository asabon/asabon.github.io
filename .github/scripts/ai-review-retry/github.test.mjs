import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSearchIssuesPages } from './github.mjs';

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

import { execFileSync } from 'node:child_process';
import {
  GH_MAX_BUFFER_BYTES,
  RATE_LIMIT_COMMAND_BODY,
  RATE_LIMIT_POLL_INTERVAL_MS,
  RATE_LIMIT_POLL_TIMEOUT_MS,
  TARGET_LABELS,
  parseTimestampMs,
} from './constants.mjs';
import {
  isRateLimitQueryReply,
  parseCodeRabbitRateLimitBody,
} from './coderabbit.mjs';
import { evaluatePrRetry } from './policy.mjs';

/**
 * エラーオブジェクトの最初の1行を返す。
 * @param {unknown} error
 * @returns {string}
 */
export function formatErrorFirstLine(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0] || 'Unknown error';
}

/**
 * gh CLI を実行して標準出力を返す。
 * @param {string[]} args
 * @returns {string}
 */
export function runGh(args) {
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
export function runGhJson(args) {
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
  const pages = runGhJson([
    'api',
    '-X',
    'GET',
    'search/issues',
    '--paginate',
    '--slurp',
    '-f',
    `q=${q}`,
    '-f',
    'per_page=100',
  ]);

  return parseSearchIssuesPages(pages);
}

/**
 * 指定オーナー配下の対象ラベル付きオープン PR を検索するためのクエリを生成する（Dependabot の PR は除外）。
 * @param {string} owner
 * @returns {string}
 */
export function buildTargetPrsSearchQuery(owner) {
  const labelTerms = TARGET_LABELS.map((label) => `"${label}"`).join(',');
  return `is:open is:pr is:public user:${owner} label:${labelTerms} -author:app/dependabot`;
}

/**
 * 指定オーナー配下の対象ラベル付きオープン PR を検索する（Dependabot の PR は除外）。
 * @param {string} owner
 * @returns {Array<{ repo: string, number: number, updatedAtMs: number }>}
 */
export function searchTargetPrs(owner) {
  return searchPrsByQuery(buildTargetPrsSearchQuery(owner));
}

/**
 * 指定オーナー配下で直近更新された PR（クローズ・マージ済み含む）を検索する（リポジトリ単位クールダウン用）。
 * @param {string} owner
 * @param {string} sinceIso
 * @returns {Array<{ repo: string, number: number, updatedAtMs: number }>}
 */
export function searchRecentPrs(owner, sinceIso) {
  return searchPrsByQuery(
    `is:pr is:public user:${owner} updated:>=${sinceIso}`,
  );
}

/**
 * ページネーションを考慮して GitHub REST API から配列を全件取得する。
 * @param {string} endpoint
 * @returns {any[]}
 */
export function fetchPaginatedArray(endpoint) {
  const pages = runGhJson(['api', endpoint, '--paginate', '--slurp']);
  if (!Array.isArray(pages)) return [];
  return pages.flat();
}

/**
 * PR にコメントを投稿し、コメント URL を返す。
 * @param {string} repo
 * @param {number} number
 * @param {string} body
 * @returns {string}
 */
export function postPrComment(repo, number, body) {
  return runGh([
    'pr',
    'comment',
    String(number),
    '--repo',
    repo,
    '--body',
    body,
  ]);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * PR に `@coderabbitai rate limit` を投稿し、CodeRabbit Bot の返信を短期ポーリングで取得する。
 * @param {string} repo
 * @param {number} number
 * @returns {{ status: 'available' | 'rate_limited', waitMinutes: number } | null}
 */
export function checkRateLimitWithPolling(repo, number) {
  const sinceMs = Date.now() - 5000;
  console.log(`  Checking rate limit via ${repo} #${number}...`);
  let checkUrl = '';
  try {
    checkUrl = postPrComment(repo, number, RATE_LIMIT_COMMAND_BODY);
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
      const comments = fetchPaginatedArray(
        `repos/${repo}/issues/${number}/comments`,
      );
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
export function evaluatePrFromGitHub(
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
  const comments = fetchPaginatedArray(
    `repos/${repo}/issues/${number}/comments`,
  );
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

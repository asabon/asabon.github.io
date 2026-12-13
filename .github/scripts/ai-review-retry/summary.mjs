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
    const labelsText = rec.labels?.length
      ? rec.labels.map((l) => `\`${l}\``).join(', ')
      : '-';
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

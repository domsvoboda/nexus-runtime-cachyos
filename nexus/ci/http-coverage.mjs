// SPDX-License-Identifier: MIT
// Includes default HTTP/1.1 semantics, zero-length HTTP/2 writes, fragmented-read checks,
// and the HTTP/2 receive-window and multi-window large-download checks.
export function hasCompleteHttpCoverage(result) {
  if (result?.code !== 0 || result.timedOut !== false || !Array.isArray(result.summary)) return false;
  if (result.summary.some(line => typeof line !== 'string' || line.startsWith('FAIL '))) return false;
  const summaries = result.summary.filter(line => line.startsWith('SUMMARY '));
  return summaries.length === 1 && summaries[0] === 'SUMMARY checks=130 failures=0';
}

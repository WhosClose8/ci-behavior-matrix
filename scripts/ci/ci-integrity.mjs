#!/usr/bin/env node
/**
 * DEV-2397: the `CI integrity` check.
 *
 * A `pull_request` run uses the workflow file from the PR head, so a PR that edits CI
 * can turn its own `PR battery` green (behavior matrix case 10). This check runs from
 * `.github/workflows/ci-integrity.yml` on `pull_request_target`: GitHub takes that
 * workflow, this script and `.github/CODEOWNERS` from the BASE branch, so the PR
 * under review cannot change them. It never checks out or runs PR code.
 *
 * Rule (shared with the merge gate, `integrityReasons` in
 * skills/merge-pr/scripts/battery-gate.mjs): every changed path the base CODEOWNERS
 * guards needs an APPROVED review on the exact head SHA from one of its code owners
 * who is not the PR author. A PR that touches no guarded path passes.
 *
 * Reviews do not start a run (a `pull_request_review` run would use the PR's own
 * workflow file). After approving, re-run the `CI integrity` job; a re-run of a
 * `pull_request_target` run still uses the base definitions.
 *
 * CLI: node scripts/ci/ci-integrity.mjs --repo <owner/repo> --pr <n> [--codeowners <path>]
 * Exit 0 = pass. Exit 1 = a guarded path lacks the approval. Exit 2 = facts unreadable.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { CODEOWNERS_PATH, integrityReasons, parseCodeowners } from '../../skills/merge-pr/scripts/battery-gate.mjs';

const ghJson = (args) =>
  JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));

/**
 * @param {string} repo
 * @param {number} prNumber
 * @param {string} codeownersText the BASE branch CODEOWNERS ('' when the base has none)
 */
export function collectIntegrityFacts(repo, prNumber, codeownersText) {
  const pr = ghJson(['api', `repos/${repo}/pulls/${prNumber}`]);
  const files = ghJson(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/files?per_page=100`]).flat();
  const reviews = ghJson(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/reviews?per_page=100`])
    .flat()
    .map((r) => ({ user: r.user?.login ?? '', state: r.state, commit_id: r.commit_id }));
  const codeowners = parseCodeowners(codeownersText);
  return {
    pr: { author: pr.user.login, headSha: pr.head.sha },
    changedFiles: files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)),
    // GitHub lists at most 3000 files; past that, assume a guarded path changed.
    filesTruncated: files.length >= 3000 || pr.changed_files > files.length,
    codeowners,
    allCodeOwners: [...new Set(codeowners.flatMap((r) => r.owners))],
    reviews,
  };
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const repo = opt('--repo');
  const pr = Number(opt('--pr'));
  const codeownersPath = opt('--codeowners') ?? CODEOWNERS_PATH;
  if (!repo || !Number.isInteger(pr) || pr <= 0) {
    console.error('usage: ci-integrity.mjs --repo <owner/repo> --pr <n> [--codeowners <path>]');
    process.exit(2);
  }
  let facts;
  try {
    facts = collectIntegrityFacts(repo, pr, existsSync(codeownersPath) ? readFileSync(codeownersPath, 'utf8') : '');
  } catch (err) {
    console.error(`CI INTEGRITY UNREADABLE: ${err.message.split('\n')[0]}`);
    process.exit(2);
  }
  const reasons = integrityReasons(facts);
  if (reasons.length === 0) {
    console.log(`CI INTEGRITY PASS: ${repo}#${pr} at ${facts.pr.headSha}`);
    return;
  }
  for (const r of reasons) console.log(`CI INTEGRITY STOP: ${r}`);
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();

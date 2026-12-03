#!/usr/bin/env node
/**
 * DEV-2397: merge-pr G3 (green on the final head) and the thread half of G2 as code.
 *
 * The gate never trusts the outcome text a run prints: it recomputes everything for
 * the PR's CURRENT head SHA from the GitHub API.
 *
 * - Required check names come from the BASE branch protection, each pinned to its
 *   app (the GitHub Actions app). A missing, pending, cancelled, skipped, neutral,
 *   failed, stale (other SHA) or wrong-app result is a stop.
 * - The `PR battery` evidence is the latest pull_request run of
 *   .github/workflows/pr-battery.yml on the head SHA: it must have succeeded, every
 *   job in it must have succeeded (a skipped job is not a pass), and every job the
 *   BASE branch's workflow expects must be present.
 * - EXEMPT_PIN_ONLY is decided here, independently of the run: exactly one changed
 *   file, `.ai-profile`, modified, no rename, a patch that only moves `Subproject
 *   commit`, the BASE `.gitmodules` declares that path, and the new commit is on
 *   the submodule repository's `main` (a pointer to an unmerged branch is not exempt). Only then may the battery
 *   jobs be skipped; `Scope` and the `PR battery` verdict must still succeed.
 * - A draft is a stop.
 * - A PR that changes a path listed in the BASE branch's .github/CODEOWNERS needs an
 *   APPROVED review on the exact head SHA from a code owner who is not the PR author.
 * - Any unresolved review thread is a stop (G2; plain PR comments stay a human read).
 *
 * CLI: node skills/merge-pr/scripts/battery-gate.mjs --repo <owner/repo> --pr <n>
 * Exit 0 = pass. Exit 1 = a stop (each reason printed). Exit 2 = the facts could not
 * be read (a stop as well: no evidence is never a pass).
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const BATTERY_WORKFLOW_PATH = '.github/workflows/pr-battery.yml';
export const BATTERY_CHECK_NAME = 'PR battery';
export const CODEOWNERS_PATH = '.github/CODEOWNERS';
/** The GitHub Actions app: every required check must come from it. */
export const GITHUB_ACTIONS_APP_ID = 15368;

/**
 * Job display names the battery verdict needs, read from the workflow text (no YAML
 * dependency): the verdict job's `needs:` list, each mapped to its `name:` turned into
 * a pattern (a `${{ ... }}` expression matches any text).
 * @param {string} workflow
 * @returns {{ job: string, pattern: RegExp }[]}
 */
export function expectedBatteryJobs(workflow) {
  const blocks = new Map();
  const lines = workflow.split('\n');
  const jobsAt = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsAt === -1) throw new Error('battery workflow has no jobs block');
  let current = null;
  for (const line of lines.slice(jobsAt + 1)) {
    if (/^\S/.test(line)) break;
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      current = header[1];
      blocks.set(current, '');
    } else if (current && /^ {4}/.test(line)) {
      blocks.set(current, `${blocks.get(current)}${line}\n`);
    }
  }
  const verdictKey = [...blocks.entries()].find(([, body]) => new RegExp(`\\n? {4}name: ${BATTERY_CHECK_NAME}\\n`).test(`\n${body}`))?.[0];
  if (!verdictKey) throw new Error('battery workflow has no PR battery verdict job');
  const needs = /\n? {4}needs: \[([^\]]*)\]/.exec(`\n${blocks.get(verdictKey)}`);
  if (!needs) throw new Error('PR battery verdict job has no needs list');
  return needs[1].split(',').map((s) => s.trim()).filter(Boolean).map((job) => {
    const body = blocks.get(job);
    if (body === undefined) throw new Error(`verdict needs unknown job ${job}`);
    const name = /\n? {4}name: (.*)\n/.exec(`\n${body}`)?.[1]?.trim() ?? job;
    const source = name.split(/\$\{\{.*?\}\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return { job, pattern: new RegExp(`^${source}$`) };
  });
}

/**
 * CODEOWNERS rules (pattern + owners); later lines win, as on GitHub.
 * @param {string} text
 * @returns {{ pattern: string, owners: string[] }[]}
 */
export function parseCodeowners(text) {
  return text.split('\n').map((line) => line.replace(/#.*/, '').trim()).filter(Boolean).map((line) => {
    const [pattern, ...owners] = line.split(/\s+/);
    // Refuse syntax this matcher does not implement rather than guess its meaning.
    if (/[?!\[\]\\]/.test(pattern)) throw new Error(`unsupported CODEOWNERS pattern: ${pattern}`);
    return { pattern, owners: owners.map((o) => o.replace(/^@/, '').toLowerCase()) };
  });
}

/**
 * GitHub CODEOWNERS pattern subset: `*` (within one segment), `**` (any depth), a
 * trailing `/` (a directory), a leading or inner `/` anchors to the root. A pattern
 * also matches everything under a directory it names.
 */
export function codeownersMatch(pattern, path) {
  const anchored = pattern.startsWith('/') || pattern.replace(/\/$/, '').includes('/');
  const body = pattern.replace(/^\//, '').replace(/\/$/, '');
  const source = body
    .split('**')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
    .join('.*');
  return new RegExp(`${anchored ? '^' : '(?:^|/)'}${source}(?:/.*)?$`).test(path);
}

/** Owners of a path under the last matching rule, or null when no rule matches. */
export function ownersFor(rules, path) {
  let owners = null;
  for (const rule of rules) if (codeownersMatch(rule.pattern, path)) owners = rule.owners;
  return owners;
}

const PIN_PATH = '.ai-profile';
const PIN_PATCH = /^@@ -1 \+1 @@\n-Subproject commit [0-9a-f]{40}\n\+Subproject commit [0-9a-f]{40}$/;

/** EXEMPT_PIN_ONLY, recomputed from the PR's own file list and the base .gitmodules. */
export function isPinOnly(f) {
  if (f.filesTruncated || !Array.isArray(f.files) || f.files.length !== 1 || !f.baseDeclaresPin || !f.pinOnMain) return false;
  const [file] = f.files;
  return file.filename === PIN_PATH && file.status === 'modified' && !file.previous_filename
    && typeof file.patch === 'string' && PIN_PATCH.test(file.patch.trim());
}

/**
 * CI-integrity stops: each changed path the BASE CODEOWNERS guards needs an APPROVED
 * review on the exact head SHA from one of its code owners who is not the PR author.
 * Shared by the merge gate and the `CI integrity` workflow (scripts/ci/ci-integrity.mjs).
 * @param {{ pr: { author: string, headSha: string }, changedFiles: string[], filesTruncated: boolean,
 *   codeowners: { pattern: string, owners: string[] }[], allCodeOwners: string[],
 *   reviews: { user: string, state: string, commit_id: string }[] }} f
 * @returns {string[]}
 */
export function integrityReasons(f) {
  const reasons = [];
  const head = f.pr.headSha;
  const author = f.pr.author.toLowerCase();
  const guarded = new Map();
  if (f.filesTruncated) guarded.set('(file list truncated)', f.allCodeOwners);
  for (const path of f.changedFiles) {
    const owners = ownersFor(f.codeowners, path);
    if (owners) guarded.set(path, owners);
  }
  if (guarded.size > 0) {
    // Each reviewer's latest decisive review counts (a later CHANGES_REQUESTED or
    // DISMISSED withdraws an approval); reviews arrive in chronological order.
    const latest = new Map();
    for (const r of f.reviews) {
      if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) latest.set(r.user.toLowerCase(), r);
    }
    const approvers = new Set(
      [...latest.entries()]
        .filter(([user, r]) => r.state === 'APPROVED' && r.commit_id === head && user !== author)
        .map(([user]) => user),
    );
    for (const [path, owners] of guarded) {
      if (!owners.some((o) => approvers.has(o))) {
        reasons.push(`CI integrity: ${path} needs an approval on ${head} from a code owner other than the author (${owners.join(', ') || 'no owner listed'})`);
      }
    }
  }
  return reasons;
}

/**
 * The decision, pure. Every input is a fact read from GitHub for the current head.
 * @returns {{ pass: boolean, reasons: string[] }}
 */
export function evaluateGate(f) {
  const reasons = [];
  const head = f.pr.headSha;

  if (f.pr.draft) reasons.push('the PR is a draft (DRAFT_NOT_VALIDATED)');

  if (!Array.isArray(f.requiredChecks) || f.requiredChecks.length === 0) {
    reasons.push('no required checks read from the base branch protection');
  }
  for (const req of f.requiredChecks ?? []) {
    if (req.app_id !== GITHUB_ACTIONS_APP_ID) {
      reasons.push(`${req.context}: branch protection does not pin it to the GitHub Actions app (app_id ${req.app_id})`);
    }
    const named = f.checkRuns.filter((r) => r.name === req.context);
    const wrongApp = named.filter((r) => r.app_id !== GITHUB_ACTIONS_APP_ID);
    if (wrongApp.length > 0) reasons.push(`${req.context}: a result from another app (${wrongApp.map((r) => r.app_id).join(', ')}) is present`);
    const own = named.filter((r) => r.app_id === GITHUB_ACTIONS_APP_ID);
    if (own.length === 0) {
      reasons.push(`${req.context}: missing on the head`);
      continue;
    }
    for (const r of own) {
      if (r.head_sha !== head) reasons.push(`${req.context}: stale (reported for ${r.head_sha}, head is ${head})`);
      else if (r.status !== 'completed') reasons.push(`${req.context}: still ${r.status}`);
      else if (r.conclusion !== 'success') reasons.push(`${req.context}: ${r.conclusion}`);
    }
  }

  const run = f.batteryRun;
  if (!run) {
    reasons.push('PR battery: no pull_request run of the battery workflow on the head');
  } else {
    if (run.event !== 'pull_request') reasons.push(`PR battery: run ${run.id} came from ${run.event}, not pull_request`);
    if (run.path !== BATTERY_WORKFLOW_PATH) reasons.push(`PR battery: run ${run.id} came from ${run.path}`);
    if (run.head_sha !== head) reasons.push(`PR battery: run ${run.id} is stale (${run.head_sha})`);
    // GitHub empties pull_requests once the PR merges; the head branch then identifies it.
    const belongs = run.pull_requests.includes(f.pr.number) || (run.pull_requests.length === 0 && run.head_branch === f.pr.headRef);
    if (!belongs) reasons.push(`PR battery: run ${run.id} does not belong to PR #${f.pr.number}`);
    if (run.conclusion !== 'success') reasons.push(`PR battery: run ${run.id} concluded ${run.conclusion ?? run.status}`);
    const pinOnly = isPinOnly(f);
    for (const job of run.jobs) {
      const exemptSkip = pinOnly && job.conclusion === 'skipped' && !['Scope', BATTERY_CHECK_NAME].includes(job.name);
      if (job.conclusion !== 'success' && !exemptSkip) reasons.push(`PR battery: job "${job.name}" is ${job.conclusion ?? job.status}`);
    }
    for (const exp of f.expectedJobs) {
      if (!run.jobs.some((j) => exp.pattern.test(j.name))) reasons.push(`PR battery: expected job ${exp.job} is missing from run ${run.id}`);
    }
  }

  reasons.push(...integrityReasons(f));

  if (f.unresolvedThreads > 0) reasons.push(`G2: ${f.unresolvedThreads} unresolved review thread(s)`);

  return { pass: reasons.length === 0, reasons };
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}
const ghJson = (args) => JSON.parse(gh(args));

/** A file on a ref; null only when GitHub answers 404. Any other error throws (exit 2). */
function readFile(repo, path, ref) {
  try {
    return gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`]);
  } catch (err) {
    if (/HTTP 404/.test(String(err.stderr ?? err.message))) return null;
    throw err;
  }
}

/**
 * True only when the PR moves the .ai-profile pointer to a commit reachable from the
 * submodule repository's main (compare status `identical` or `behind`). Any other
 * shape or any error is false, so the battery is required.
 */
function pointerOnMain(repo, gitmodules, files) {
  const target = files.length === 1 && files[0].filename === PIN_PATH ? /\+Subproject commit ([0-9a-f]{40})/.exec(files[0].patch ?? '')?.[1] : undefined;
  const url = /\[submodule "\.ai-profile"\][^[]*?url\s*=\s*(\S+)/.exec(gitmodules)?.[1];
  const name = url && /^\.\.\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(url)?.[1];
  if (!target || !name) return false;
  try {
    const status = ghJson(['api', `repos/${repo.split('/')[0]}/${name}/compare/main...${target}`]).status;
    return status === 'identical' || status === 'behind';
  } catch {
    return false;
  }
}

/** Reads every fact for the PR's current head. Throws when one cannot be read. */
export function collectFacts(repo, prNumber) {
  const pr = ghJson(['api', `repos/${repo}/pulls/${prNumber}`]);
  const head = pr.head.sha;
  const base = pr.base.ref;

  const protection = ghJson(['api', `repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`]);
  const requiredChecks = (protection.checks ?? []).map((c) => ({ context: c.context, app_id: c.app_id ?? null }));

  const checkRuns = ghJson(['api', '--paginate', '--slurp', `repos/${repo}/commits/${head}/check-runs?filter=latest&per_page=100`])
    .flatMap((page) => page.check_runs)
    .map((r) => ({ name: r.name, head_sha: r.head_sha, status: r.status, conclusion: r.conclusion, app_id: r.app?.id ?? null }));

  const runs = ghJson(['api', `repos/${repo}/actions/workflows/pr-battery.yml/runs?head_sha=${head}&event=pull_request&per_page=20`]).workflow_runs ?? [];
  const latest = runs.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
  const batteryRun = latest && {
    id: latest.id,
    event: latest.event,
    path: latest.path,
    head_sha: latest.head_sha,
    status: latest.status,
    conclusion: latest.conclusion,
    head_branch: latest.head_branch,
    pull_requests: (latest.pull_requests ?? []).map((p) => p.number),
    jobs: ghJson(['api', '--paginate', '--slurp', `repos/${repo}/actions/runs/${latest.id}/jobs?filter=latest&per_page=100`])
      .flatMap((page) => page.jobs)
      .map((j) => ({ name: j.name, status: j.status, conclusion: j.conclusion })),
  };

  const workflow = readFile(repo, BATTERY_WORKFLOW_PATH, base);
  if (workflow === null) throw new Error(`cannot read ${BATTERY_WORKFLOW_PATH} on ${base}`);
  // 404 means the base has no CODEOWNERS yet (no guarded path); any other error is unreadable.
  const codeownersText = readFile(repo, CODEOWNERS_PATH, base) ?? '';
  const codeowners = parseCodeowners(codeownersText);

  const files = ghJson(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/files?per_page=100`]).flat();
  const gitmodules = readFile(repo, '.gitmodules', base) ?? '';
  const pinOnMain = pointerOnMain(repo, gitmodules, files);
  const changedFiles = files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));

  const reviews = ghJson(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/reviews?per_page=100`])
    .flat()
    .map((r) => ({ user: r.user?.login ?? '', state: r.state, commit_id: r.commit_id }));

  const [owner, name] = repo.split('/');
  const threads = ghJson([
    'api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `pr=${prNumber}`,
    '-f', 'query=query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){reviewThreads(first:100){totalCount nodes{isResolved}}}}}',
  ]).data.repository.pullRequest.reviewThreads;
  const unresolved = threads.nodes.filter((t) => !t.isResolved).length + Math.max(0, threads.totalCount - threads.nodes.length);

  return {
    pr: { number: prNumber, headRef: pr.head.ref, headSha: head, draft: Boolean(pr.draft), author: pr.user.login },
    requiredChecks,
    checkRuns,
    batteryRun,
    expectedJobs: expectedBatteryJobs(workflow),
    changedFiles,
    files: files.map((x) => ({ filename: x.filename, status: x.status, previous_filename: x.previous_filename ?? null, patch: x.patch })),
    pinOnMain,
    baseDeclaresPin: /^\s*path\s*=\s*\.ai-profile\s*$/m.test(gitmodules),
    // GitHub lists at most 3000 files; at that size the gate assumes a guarded path changed.
    filesTruncated: files.length >= 3000 || pr.changed_files > files.length,
    codeowners,
    allCodeOwners: [...new Set(codeowners.flatMap((r) => r.owners))],
    reviews,
    unresolvedThreads: unresolved,
  };
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const repo = opt('--repo');
  const pr = opt('--pr');
  if (!repo || !pr) {
    console.error('usage: battery-gate.mjs --repo <owner/repo> --pr <n>');
    process.exit(2);
  }
  let facts;
  try {
    facts = collectFacts(repo, Number(pr));
  } catch (err) {
    console.error(`GATE UNREADABLE: ${err.message.split('\n')[0]}`);
    process.exit(2);
  }
  const result = evaluateGate(facts);
  if (result.pass) {
    console.log(`GATE PASS: ${repo}#${pr} at ${facts.pr.headSha}`);
    return;
  }
  console.log(`GATE STOP: ${repo}#${pr} at ${facts.pr.headSha}`);
  for (const reason of result.reasons) console.log(`- ${reason}`);
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();

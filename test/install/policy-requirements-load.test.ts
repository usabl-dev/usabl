/**
 * A pull request whose design requirements do not load at its head cannot merge, and an approval
 * does not clear it. A pull request that repairs requirements that do not load at the base still
 * passes once it has the approval a guarded change needs, because its head loads. A pull request
 * that leaves the requirements alone is judged as before.
 *
 * These tests run the generated gate's own step scripts, as GitHub runs them, with bash
 * --noprofile --norc -eo pipefail: the judge's last two steps (resolve the verdict, then Enforce
 * accessibility), the policy job's Enforce policy step, and the usabl-required step. The engine is
 * built from src, so the steps run this change. Each pull request is a real git repository with a
 * base commit and a head commit. The judge's Result is the one the judge wrote for each case: an
 * idle run, because no UI file changed. The GitHub reviews and permission reads go to a stand-in
 * loaded into the engine's node process, so no request leaves the machine.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { USABL_GATE_WORKFLOW } from '../../src/install/ci.js';
import { engineTreeDigestCommand } from '../../src/install/artifact-fetch.js';
import { bundle, git, makeWork, removeWork, write } from '../support/real-stop-hook.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

interface Step {
  name?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  env?: Record<string, string>;
  steps: Step[];
}

const workflow = load(USABL_GATE_WORKFLOW) as { jobs: Record<string, Job> };

function jobOf(name: string): Job {
  const job = workflow.jobs[name];
  if (job === undefined) throw new Error(`the gate has no job ${name}`);
  return job;
}

function stepOf(job: string, name: string): Step {
  const step = jobOf(job).steps.find((entry) => entry.name === name);
  if (step === undefined || step.run === undefined) throw new Error(`${job} has no step ${name}`);
  return step;
}

// Fills each expression in a job or step env value from the table, and refuses one it does not
// know, so a new expression in the workflow cannot pass through as text.
function filled(env: Record<string, string> | undefined, expressions: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    out[key] = value.replace(/\$\{\{[^}]*\}\}/gu, (expression) => {
      const known = expressions[expression];
      if (known === undefined) throw new Error(`no value for ${expression} in ${key}`);
      return known;
    });
  }
  return out;
}

function bash(run: string, env: Record<string, string>, cwd: string): { status: number; output: string } {
  const outcome = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run], {
    cwd,
    env,
    encoding: 'utf8',
  });
  if (outcome.error !== undefined) throw outcome.error;
  return { status: outcome.status ?? 1, output: `${outcome.stdout}${outcome.stderr}` };
}

const GOOD_YAML = [
  'version: 1',
  'requirements:',
  '  - id: home-welcome',
  '    kind: content',
  '    surface: home',
  '    description: welcome heading',
  '    assertion:',
  '      type: content',
  '      selector: h1',
  '      expectedText: Welcome',
  '    approved: true',
  '',
].join('\n');
// The investigation's broken file: a valid requirement followed by a line that does not parse.
const BAD_YAML = `${GOOD_YAML}  broken: [1, 2\n`;
const REQUIREMENTS_FILE = 'design/requirements/home.yaml';

const CONFIG = `${JSON.stringify(
  {
    appBaseUrl: 'http://127.0.0.1:5173',
    uiFileGlobs: ['web/**'],
    discovery: { routerFile: '', wideBlastGlobs: [] },
    surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/index.html', files: ['web/index.html'] }],
    guardedPaths: ['.github/CODEOWNERS'],
    requirements: 'design/requirements',
  },
  null,
  2,
)}\n`;

const BUILD_DIGEST = createHash('sha256').update('scratch build').digest('hex');
const OWNER = 'owner-a';
const AUTHOR = 'author-b';

// Stands in for the GitHub API in the policy job's node process. Each login in
// STAND_IN_APPROVALS approved the head, and every login has write permission.
const STAND_IN = `const approvals = JSON.parse(process.env.STAND_IN_APPROVALS ?? '[]');
const head = process.env.STAND_IN_HEAD;
globalThis.fetch = async (url) => {
  const text = String(url);
  let body;
  if (/\\/pulls\\/\\d+\\/reviews\\?/.test(text)) {
    body = approvals.map((login) => ({ user: { login }, state: 'APPROVED', commit_id: head }));
  } else if (/\\/collaborators\\/[^/]+\\/permission$/.test(text)) {
    body = { permission: 'write' };
  } else {
    return new Response('', { status: 404 });
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};
`;

let work = '';
let engine = '';
let engineTreeDigest = '';
let standIn = '';
let caseCount = 0;

beforeAll(async () => {
  work = await makeWork('usabl-requirements-load-');
  await bundle(work, 'usabl-engine');
  engine = join(work, 'usabl-engine');
  const digest = spawnSync('bash', ['-c', `echo "$${engineTreeDigestCommand(engine)}"`], { encoding: 'utf8' });
  engineTreeDigest = digest.stdout.trim();
  standIn = join(work, 'github-stand-in.mjs');
  await writeFile(standIn, STAND_IN);
}, 180_000);

afterAll(async () => {
  await removeWork(work);
});

interface PullRequest {
  repo: string;
  base: string;
  head: string;
}

/**
 * A repository whose main branch holds the base files, and a pull request branch that writes the
 * head files on top (null deletes one). The checkout is left at the base commit with the head's
 * objects present, as the policy job checks it out.
 */
async function pullRequest(base: Record<string, string>, head: Record<string, string | null>): Promise<PullRequest> {
  caseCount += 1;
  const repo = join(work, 'repos', `case-${String(caseCount)}`);
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  const files: Record<string, string> = {
    'usabl.config.json': CONFIG,
    '.github/CODEOWNERS': `* @${OWNER}\n`,
    'web/index.html': '<!doctype html><html lang="en"><head><title>Home</title></head><body><main><h1>Welcome</h1></main></body></html>\n',
    'README.md': '# scratch\n',
    ...base,
  };
  for (const [path, text] of Object.entries(files)) await write(repo, path, text);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'switch', '-q', '-c', 'pr');
  for (const [path, text] of Object.entries(head)) {
    if (text === null) git(repo, 'rm', '-q', path);
    else await write(repo, path, text);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'head');
  const headSha = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'switch', '-q', '--detach', baseSha);
  return { repo, base: baseSha, head: headSha };
}

/** The Result the judge wrote for an idle run: no UI file changed, so nothing was checked. */
function idleResult(summary: string, dirtyGuardedPaths: string[], changedFiles: string[]): string {
  return JSON.stringify({
    schemaVersion: 'usabl.result.v1',
    verdict: dirtyGuardedPaths.length === 0 ? null : 'approval_required',
    summary,
    screens: [],
    coverage: { changedFiles, affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: true },
    findings: [],
    receipt: null,
    dirtyGuardedPaths,
    exitCode: dirtyGuardedPaths.length === 0 ? 0 : 2,
    accessibilityVerdict: null,
    accessibilityExitCode: 0,
    paidDownCount: 0,
    floorHeadroom: [],
    floorUnconfirmed: [],
    judge: { isolatedBrowser: true, blockedRequests: 0, buildDigest: BUILD_DIGEST },
  });
}

interface GateRun {
  scan: string;
  verdict: string;
  policyStatus: number;
  policy: string;
  required: { status: number; output: string };
}

/**
 * Runs the judge's verdict and Enforce accessibility steps on the judge's Result, the policy job's
 * Enforce policy step at the base checkout, and usabl-required on the results, for one event.
 */
async function runGate(
  pr: PullRequest,
  result: string,
  options: { event: 'pull_request' | 'pull_request_review'; approvals: string[] },
): Promise<GateRun> {
  const runnerTemp = join(pr.repo, '..', `${pr.repo.split('/').pop() ?? 'case'}-${options.event}-${options.approvals.length}`);
  await mkdir(join(runnerTemp, 'usabl-judge'), { recursive: true });
  await symlink(engine, join(runnerTemp, 'usabl-engine'), 'dir');
  const resultPath = join(runnerTemp, 'usabl-judge', 'usabl-result.json');
  await writeFile(resultPath, result);
  const base = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    RUNNER_TEMP: runnerTemp,
  };
  const expressions: Record<string, string> = {
    '${{ github.event.pull_request.base.sha }}': pr.base,
    '${{ github.event.pull_request.head.sha }}': pr.head,
    '${{ github.event.pull_request.number }}': '7',
    '${{ needs.usabl-engine.outputs.engine_tree_digest }}': engineTreeDigest,
    '${{ runner.temp }}': runnerTemp,
    '${{ secrets.GITHUB_TOKEN }}': 'job-token',
  };

  // usabl-scan: resolve the verdict, then Enforce accessibility.
  const output = join(runnerTemp, 'github-output');
  await writeFile(output, '');
  const exitCode = String((JSON.parse(result) as { exitCode: number }).exitCode);
  const resolve = bash(
    stepOf('usabl-scan', 'Validate the Result and resolve the verdict').run ?? '',
    {
      ...base,
      ...filled(jobOf('usabl-scan').env, expressions),
      GITHUB_OUTPUT: output,
      USABL_EXIT: exitCode,
      USABL_BUILD_DIGEST: BUILD_DIGEST,
    },
    runnerTemp,
  );
  const published = await readFile(output, 'utf8');
  const verdict = /^verdict=(.*)$/mu.exec(published)?.[1] ?? '';
  const enforceExit = /^enforce_exit=(.*)$/mu.exec(published)?.[1] ?? '';
  const resultDigest = /^result_digest=(.*)$/mu.exec(published)?.[1] ?? '';
  const enforceAccessibility = bash(
    stepOf('usabl-scan', 'Enforce accessibility').run ?? '',
    { ...base, VERDICT: verdict, ENFORCE_EXIT: enforceExit },
    runnerTemp,
  );
  const scan = resolve.status === 0 && enforceAccessibility.status === 0 ? 'success' : 'failure';

  // usabl-policy: the Result as the artifact fetch leaves it, then Enforce policy at the base.
  const downloads = join(runnerTemp, 'usabl-download-result');
  await mkdir(downloads);
  await writeFile(join(downloads, 'usabl-result.json'), result);
  const event = join(runnerTemp, 'event.json');
  await writeFile(event, JSON.stringify({ pull_request: { number: 7, user: { login: AUTHOR }, head: { sha: pr.head } } }));
  const policyStep = stepOf('usabl-policy', 'Enforce policy');
  const policy = bash(
    policyStep.run ?? '',
    {
      ...base,
      ...filled(jobOf('usabl-policy').env, expressions),
      ...filled(policyStep.env, { ...expressions, '${{ needs.usabl-scan.outputs.result_digest }}': resultDigest }),
      GITHUB_EVENT_PATH: event,
      GITHUB_REPOSITORY: 'example/app',
      NODE_OPTIONS: `--import=${standIn}`,
      STAND_IN_APPROVALS: JSON.stringify(options.approvals),
      STAND_IN_HEAD: pr.head,
    },
    pr.repo,
  );

  // usabl-required, with each job's result for the event.
  const review = options.event === 'pull_request_review';
  const results: Record<string, string> = {
    '${{ github.event_name }}': options.event,
    '${{ needs.usabl-engine.result }}': 'success',
    '${{ needs.build-app.result }}': review ? 'skipped' : 'success',
    '${{ needs.usabl-scan.result }}': scan,
    '${{ needs.gate-comment.result }}': review ? 'skipped' : 'success',
    '${{ needs.usabl-policy.result }}': policy.status === 0 ? 'success' : 'failure',
    '${{ needs.usabl-scan.outputs.verdict }}': verdict,
  };
  const required = bash(
    stepOf('usabl-required', 'Decide the merge gate').run ?? '',
    { ...base, ...filled(stepOf('usabl-required', 'Decide the merge gate').env, results) },
    runnerTemp,
  );
  return { scan, verdict, policyStatus: policy.status, policy: policy.output, required };
}

const VERIFIED = 'usabl required gate: no blocking checks';
const NOT_VERIFIED = 'usabl required gate: NO PASS';

describe('the gate on a pull request whose requirements do not load at its head', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // Case I: the base requirements load. The head breaks the requirements file and changes prose.
  // The judge reads the base copy, so its run is idle, and the guard reports the changed file.
  const caseI = (): Promise<PullRequest> =>
    pullRequest({ [REQUIREMENTS_FILE]: GOOD_YAML }, { [REQUIREMENTS_FILE]: BAD_YAML, 'README.md': '# scratch\nmore prose\n' });
  const caseIResult = idleResult('approval required: 1 guarded path(s) changed', [REQUIREMENTS_FILE], ['README.md', REQUIREMENTS_FILE]);

  it('stays blocked on the pull request event with a code owner approval of the head', async () => {
    const gate = await runGate(await caseI(), caseIResult, { event: 'pull_request', approvals: [OWNER] });

    // The judge's run is idle, so accessibility passes; the block is the policy job's.
    expect(gate.scan).toBe('success');
    expect(gate.verdict).toBe('pass');
    expect(gate.policy).not.toContain('policy owner approved current head');
    expect(gate.policyStatus).toBe(3);
    expect(gate.required.status, gate.required.output).toBe(1);
    expect(gate.required.output).toContain(NOT_VERIFIED);
    expect(gate.required.output).toContain('the usabl-policy job was failure');
  });

  it('stays blocked when a code owner approves and the gate runs again on the review event', async () => {
    const gate = await runGate(await caseI(), caseIResult, { event: 'pull_request_review', approvals: [OWNER] });

    expect(gate.policyStatus).toBe(3);
    expect(gate.required.status, gate.required.output).toBe(1);
    expect(gate.required.output).toContain(NOT_VERIFIED);
  });

  it('names the file and its error, and says an approval does not clear it and the fix is in the pull request', async () => {
    const gate = await runGate(await caseI(), caseIResult, { event: 'pull_request', approvals: [OWNER] });

    expect(gate.policy).toContain(REQUIREMENTS_FILE);
    expect(gate.policy).toMatch(/intake YAML is invalid/u);
    expect(gate.policy).toContain('do not load at the head of this pull request');
    expect(gate.policy).toContain('An approval does not clear this');
    expect(gate.policy).toContain('Fix the requirements in this pull request');
  });

  it('stays blocked with no approval, with the same reason', async () => {
    const gate = await runGate(await caseI(), caseIResult, { event: 'pull_request', approvals: [] });

    expect(gate.policyStatus).toBe(3);
    expect(gate.policy).toContain('do not load at the head of this pull request');
    expect(gate.required.status).toBe(1);
  });
});

describe('the gate on a pull request that repairs requirements that do not load at the base', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // The base requirements do not load, so the judge's Result says so. The head repairs the file.
  const repair = (): Promise<PullRequest> =>
    pullRequest({ [REQUIREMENTS_FILE]: BAD_YAML }, { [REQUIREMENTS_FILE]: GOOD_YAML });
  const repairResult = idleResult(
    'approval required: 1 guarded path(s) changed; the requirements could not be loaded',
    [REQUIREMENTS_FILE],
    [REQUIREMENTS_FILE],
  );

  it('passes once a code owner approves the head', async () => {
    const gate = await runGate(await repair(), repairResult, { event: 'pull_request_review', approvals: [OWNER] });

    expect(gate.policyStatus, gate.policy).toBe(0);
    expect(gate.policy).toContain('policy owner approved current head');
    expect(gate.required.status, gate.required.output).toBe(0);
    expect(gate.required.output).toContain(VERIFIED);
  });

  it('needs that approval, as any guarded change does', async () => {
    const gate = await runGate(await repair(), repairResult, { event: 'pull_request', approvals: [] });

    expect(gate.policyStatus).toBe(2);
    expect(gate.policy).toContain('approval required');
    expect(gate.required.status).toBe(1);
  });
});

describe('the gate on a pull request that leaves the requirements alone', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('passes a prose change on a base whose requirements do not load, as before', async () => {
    // Investigation case A. Nothing in the pull request is a guarded file, so the policy job has
    // nothing to decide, and the idle judge run passes.
    const pr = await pullRequest({ [REQUIREMENTS_FILE]: BAD_YAML }, { 'README.md': '# scratch\nmore prose\n' });
    const result = idleResult('approval required: the requirements could not be loaded', [REQUIREMENTS_FILE], ['README.md']);
    const gate = await runGate(pr, result, { event: 'pull_request', approvals: [] });

    expect(gate.policyStatus).toBe(0);
    expect(gate.policy).toContain('no policy change');
    expect(gate.required.status, gate.required.output).toBe(0);
  });

  // The head's requirements do not load either, but only because the base's do not, and this pull
  // request does not touch them. It is judged on its CODEOWNERS change alone.
  const ownersChange = (): Promise<PullRequest> =>
    pullRequest({ [REQUIREMENTS_FILE]: BAD_YAML }, { '.github/CODEOWNERS': `* @${OWNER}\n# owners\n` });
  const ownersResult = idleResult(
    'approval required: 1 guarded path(s) changed; the requirements could not be loaded',
    ['.github/CODEOWNERS', REQUIREMENTS_FILE],
    ['.github/CODEOWNERS'],
  );

  it('asks only for the approval of another guarded change on that base', async () => {
    const gate = await runGate(await ownersChange(), ownersResult, { event: 'pull_request', approvals: [] });

    expect(gate.policyStatus).toBe(2);
    expect(gate.policy).toContain('approval required');
    expect(gate.policy).not.toContain('do not load');
  });

  it('passes that change once a code owner approves it', async () => {
    const gate = await runGate(await ownersChange(), ownersResult, { event: 'pull_request_review', approvals: [OWNER] });

    expect(gate.policyStatus, gate.policy).toBe(0);
    expect(gate.required.status, gate.required.output).toBe(0);
  });

  it('passes a requirements change that loads, with an approval, as before', async () => {
    const pr = await pullRequest({ [REQUIREMENTS_FILE]: GOOD_YAML }, { [REQUIREMENTS_FILE]: GOOD_YAML.replace('welcome heading', 'the welcome heading') });
    const result = idleResult('approval required: 1 guarded path(s) changed', [REQUIREMENTS_FILE], [REQUIREMENTS_FILE]);
    const gate = await runGate(pr, result, { event: 'pull_request_review', approvals: [OWNER] });

    expect(gate.policyStatus, gate.policy).toBe(0);
    expect(gate.required.status, gate.required.output).toBe(0);
  });
});

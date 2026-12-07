/**
 * The line the generated gate prints when the accessibility verdict is not a pass. The judge's
 * verdict step publishes `verdict` (pass or fail, or nothing when the step never finished) and
 * `enforce_exit`, the exit code of `usabl enforce accessibility`, which is empty when the judge
 * produced no valid Result. The Enforce accessibility step prints one line for each case and exits
 * 1 for every value other than pass. Only a regression has accessibility barriers, so only its line
 * says so. The other lines say what holds the merge: a change usabl could not check or decide, a
 * run that reached no verdict, or a judge that produced no valid Result or no verdict at all.
 *
 * Each step is run as the shell GitHub runs, bash -e, against a stub engine.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { docsGateWorkflowFor, gateWorkflowFor } from '../../src/install/ci.js';
import { engineTreeDigestCommand } from '../../src/install/artifact-fetch.js';

interface Step {
  name?: string;
  run?: string;
  env?: Record<string, string>;
}

interface Workflow {
  jobs: Record<string, { steps: Step[] }>;
}

function step(body: string, name: string): Step {
  const found = (load(body) as Workflow).jobs['usabl-scan']?.steps.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`usabl-scan has no step ${name}`);
  return found;
}

const tempDirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'usabl-verdict-hint-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
});

function bash(run: string, env: Record<string, string>, cwd?: string): { status: number; stdout: string } {
  const outcome = spawnSync('bash', ['-e', '-c', run], { env: { ...process.env, ...env }, cwd, encoding: 'utf8' });
  return { status: outcome.status ?? 1, stdout: outcome.stdout };
}

function treeDigest(dir: string): string {
  const outcome = spawnSync('bash', ['-e', '-c', `echo ${engineTreeDigestCommand(dir)}`.replace('echo (', 'echo $(')], { encoding: 'utf8' });
  return outcome.stdout.trim();
}

const BARRIERS = 'accessibility verdict is fail; see the usabl comment for the accessibility barriers';
const NOT_CHECKED = 'accessibility verdict is fail; usabl could not check or decide all of this change; see the usabl comment for what is left';
const NO_VERDICT = 'accessibility verdict is fail; the usabl run reached no accessibility verdict; see the usabl comment for why';
const NO_RESULT =
  'accessibility verdict is fail; the judge produced no valid Result, so there is no usabl comment; see the log of the step that resolves the verdict';
const MISSING = 'accessibility verdict is missing; the judge did not publish one, so there is no usabl comment; see the usabl-scan log';

// Every value the verdict step can publish, and the one line the Enforce step prints for it.
const CASES: Array<{ what: string; verdict: string; enforceExit: string; status: number; line: string | null }> = [
  { what: 'a pass', verdict: 'pass', enforceExit: '0', status: 0, line: null },
  { what: 'a regression', verdict: 'fail', enforceExit: '1', status: 1, line: BARRIERS },
  { what: 'a run held by a coverage gap or an undecided check', verdict: 'fail', enforceExit: '3', status: 1, line: NOT_CHECKED },
  { what: 'a run that reached no verdict', verdict: 'fail', enforceExit: '4', status: 1, line: NO_VERDICT },
  { what: 'an enforce that exited with another code', verdict: 'fail', enforceExit: '2', status: 1, line: NO_VERDICT },
  { what: 'a judge with no valid Result', verdict: 'fail', enforceExit: '', status: 1, line: NO_RESULT },
  { what: 'a missing verdict', verdict: '', enforceExit: '', status: 1, line: MISSING },
];

const GATES = [
  { name: 'the app gate', body: gateWorkflowFor('main') },
  { name: 'the app gate with submodules', body: gateWorkflowFor('trunk', true) },
  { name: 'the docs gate', body: docsGateWorkflowFor('main') },
  { name: 'the docs gate with submodules', body: docsGateWorkflowFor('trunk', true) },
];

describe.each(GATES)('$name', ({ body }) => {
  const enforce = step(body, 'Enforce accessibility');
  const enforceLine = (verdict: string, enforceExit: string): { status: number; stdout: string } =>
    bash(enforce.run ?? '', { VERDICT: verdict, ENFORCE_EXIT: enforceExit });

  it('reads the verdict and the enforce exit code only from the verdict step', () => {
    expect(enforce.env).toEqual({
      VERDICT: '${{ steps.verdict.outputs.verdict }}',
      ENFORCE_EXIT: '${{ steps.verdict.outputs.enforce_exit }}',
    });
  });

  it.each(CASES)('prints a true line for $what', ({ verdict, enforceExit, status, line }) => {
    const outcome = enforceLine(verdict, enforceExit);
    expect(outcome.status).toBe(status);
    expect(outcome.stdout).toBe(line === null ? '' : `${line}\n`);
  });

  it('says accessibility barriers only for a regression', () => {
    for (const { verdict, enforceExit } of CASES) {
      const says = enforceLine(verdict, enforceExit).stdout.includes('accessibility barriers');
      expect(says, `${verdict}:${enforceExit}`).toBe(verdict === 'fail' && enforceExit === '1');
    }
  });

  it('never exits 2', () => {
    for (const verdict of ['pass', 'fail', '', 'other']) {
      for (const enforceExit of ['', '0', '1', '2', '3', '4']) {
        expect(enforceLine(verdict, enforceExit).status, `${verdict}:${enforceExit}`).not.toBe(2);
      }
    }
  });

  describe('the verdict step and the Enforce step together, against a stub engine', () => {
    const DIGEST = 'c'.repeat(64);
    const resolveRun = step(body, 'Validate the Result and resolve the verdict').run ?? '';

    // Everything the verdict step writes to the step output file.
    function publish(result: string | null, usablExit: string, engineExit: number): string {
      const temp = scratch();
      mkdirSync(join(temp, 'usabl-judge'), { recursive: true });
      mkdirSync(join(temp, 'usabl-engine', 'dist'), { recursive: true });
      writeFileSync(join(temp, 'usabl-engine', 'dist', 'cli.js'), `process.exit(${engineExit});\n`);
      const tree = treeDigest(join(temp, 'usabl-engine'));
      if (result !== null) writeFileSync(join(temp, 'usabl-judge', 'usabl-result.json'), result);
      const output = join(temp, 'github-output');
      writeFileSync(output, '');
      bash(resolveRun, { RUNNER_TEMP: temp, GITHUB_OUTPUT: output, USABL_EXIT: usablExit, USABL_BUILD_DIGEST: DIGEST, ENGINE_TREE_DIGEST: tree }, temp);
      return readFileSync(output, 'utf8');
    }

    function resolve(result: string | null, usablExit: string, engineExit: number): { verdict: string; enforceExit: string | null } {
      const written = publish(result, usablExit, engineExit);
      return {
        verdict: /^verdict=(.*)$/m.exec(written)?.[1] ?? '',
        enforceExit: /^enforce_exit=(.*)$/m.exec(written)?.[1] ?? null,
      };
    }

    const validResult = (exitCode: number): string =>
      JSON.stringify({
        schemaVersion: 'usabl.result.v1',
        exitCode,
        accessibilityExitCode: exitCode,
        judge: { isolatedBrowser: true, blockedRequests: 0, buildDigest: DIGEST },
      });

    it.each([
      { what: 'a pass', exit: 0, verdict: 'pass', line: null },
      { what: 'a regression', exit: 1, verdict: 'fail', line: BARRIERS },
      { what: 'a run held by a coverage gap or an undecided check', exit: 3, verdict: 'fail', line: NOT_CHECKED },
      { what: 'a run that reached no verdict', exit: 4, verdict: 'fail', line: NO_VERDICT },
    ])('publishes the enforce exit code for $what, and the Enforce step prints its line', ({ exit, verdict, line }) => {
      const published = resolve(validResult(exit), String(exit), exit);
      expect(published).toEqual({ verdict, enforceExit: String(exit) });
      const outcome = enforceLine(published.verdict, published.enforceExit ?? '');
      expect(outcome.stdout).toBe(line === null ? '' : `${line}\n`);
      expect(outcome.status).toBe(exit === 0 ? 0 : 1);
    }, 30_000);

    it('writes exactly the enforce exit code, the verdict, and the digest, in that order', () => {
      const regression = publish(validResult(1), '1', 1);
      expect(regression).toMatch(/^enforce_exit=1\nverdict=fail\nresult_digest=[0-9a-f]{64}\n$/);
      expect(publish(null, '0', 0)).toBe('enforce_exit=\nverdict=fail\nresult_digest=\n');
    }, 30_000);

    it('publishes an empty enforce exit code when the judge produced no valid Result', () => {
      for (const result of [null, '', validResult(0).replace('usabl.result.v1', 'usabl.result.v0')]) {
        const published = resolve(result, '0', 0);
        expect(published).toEqual({ verdict: 'fail', enforceExit: '' });
        const outcome = enforceLine(published.verdict, published.enforceExit ?? '');
        expect(outcome).toEqual({ status: 1, stdout: `${NO_RESULT}\n` });
      }
    }, 60_000);
  });
});

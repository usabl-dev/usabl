/**
 * `usabl install --ci` writes the default-branch history workflow beside the gate. The workflow is
 * security-critical in the same way the gate is: the job that runs the application must never hold
 * write access, and the one job that writes must run no application code and never force a push.
 */
import { execFileSync } from 'node:child_process';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import { ENGINE_CHECK } from '../../src/install/artifact-fetch.js';
import { countDraftEngineRefLines, EXPECTED_ENGINE_REF_LINES, USABL_GATE_WORKFLOW, USABL_GATE_WORKFLOW_PATH } from '../../src/install/ci.js';
import { installCi, USABL_HISTORY_WORKFLOW, USABL_HISTORY_WORKFLOW_PATH } from '../../src/install/history-ci.js';

function memoryFs(files: Record<string, string>): InstallFs & { store: Record<string, string> } {
  const store = { ...files };
  return {
    readFile: async (path) => store[path] ?? null,
    glob: async (patterns) => Object.keys(store).filter((f) => patterns.some((p) => matchGlob(p, f))),
    writeFile: async (path, contents) => {
      store[path] = contents;
    },
    store,
  };
}

interface Step { name?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> }
interface Job { permissions?: Record<string, string>; needs?: string | string[]; if?: string; outputs?: Record<string, string>; steps: Step[] }
const parsed = load(USABL_HISTORY_WORKFLOW) as { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, Job> };

describe('the history workflow', () => {
  it('runs on pushes to main, on a schedule, and by hand, and reads only by default', () => {
    expect(Object.keys(parsed.on).sort()).toEqual(['push', 'schedule', 'workflow_dispatch']);
    expect(parsed.on['push']).toEqual({ branches: ['main'] });
    expect(parsed.permissions).toEqual({ contents: 'read' });
  });

  it('scans with read access only, and writes in a job that needs the scan', () => {
    expect(Object.keys(parsed.jobs)).toEqual(['usabl-engine', 'history-scan', 'history-append', 'overdue-debt']);
    expect(parsed.jobs['usabl-engine']!.permissions).toEqual({ contents: 'read' });
    // actions: read is for the artifact fetch only: it lists this run's artifacts and downloads them.
    expect(parsed.jobs['history-scan']!.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(parsed.jobs['history-append']!.permissions).toEqual({ contents: 'write', actions: 'read' });
    expect(parsed.jobs['history-append']!.needs).toEqual(['usabl-engine', 'history-scan']);
    // The overdue debt report reads only, like the scan.
    expect(parsed.jobs['overdue-debt']!.permissions).toEqual({ contents: 'read', actions: 'read' });
  });

  it('builds the engine with the same job as the gate, from the public repository with no token', () => {
    const gate = load(USABL_GATE_WORKFLOW) as { jobs: Record<string, Job> };
    expect(parsed.jobs['usabl-engine']).toEqual(gate.jobs['usabl-engine']);
    expect(USABL_HISTORY_WORKFLOW).not.toContain('secrets.');
  });

  it('checks the engine archive against the engine job digest before either job runs it', () => {
    for (const id of ['history-scan', 'history-append', 'overdue-debt']) {
      const steps = parsed.jobs[id]!.steps;
      const fetch = steps.findIndex((step) => step.env?.['ARTIFACT_NAME'] === 'usabl-engine');
      expect(fetch, id).toBeGreaterThan(-1);
      const verify = steps[fetch];
      expect(verify?.env?.['ENGINE_DIGEST'], id).toBe('${{ needs.usabl-engine.outputs.engine_digest }}');
      expect(verify?.run, id).toContain('sha256sum -c -');
      const firstEngineRun = steps.findIndex((step) => /usabl-engine\/dist\/cli\.js/.test(step.run ?? ''));
      expect(firstEngineRun, id).toBeGreaterThan(fetch);
    }
  });

  it('never extracts an artifact with actions/download-artifact, and checks the engine tree before each engine run', () => {
    expect(USABL_HISTORY_WORKFLOW).not.toMatch(/uses: actions\/download-artifact/);
    for (const id of ['history-scan', 'history-append', 'overdue-debt']) {
      expect(parsed.jobs[id] as Job & { env?: Record<string, string> }).toMatchObject({
        env: { ENGINE_TREE_DIGEST: '${{ needs.usabl-engine.outputs.engine_tree_digest }}' },
      });
      for (const step of parsed.jobs[id]!.steps) {
        const run = step.run ?? '';
        const engineRun = run.search(/"\$\{RUNNER_TEMP\}\/usabl-engine\/dist\/cli\.js"|node node_modules\//);
        if (engineRun === -1) continue;
        const check = run.indexOf('[[ "${ENGINE_TREE_DIGEST}" =~ ^[0-9a-f]{64}$ ]]');
        expect(check, `${id}: ${step.name}`).toBeGreaterThan(-1);
        expect(check, `${id}: ${step.name}`).toBeLessThan(engineRun);
      }
    }
  });

  it('gives the writing job no cache and no npm, so nothing the scan wrote can reach it', () => {
    for (const step of parsed.jobs['history-append']!.steps) {
      expect(step.uses ?? '').not.toMatch(/^actions\/cache/);
      expect(step.run ?? '').not.toMatch(/\bnpm\b/);
    }
  });

  it('turns the setup-node package cache off in every job, because omitting it leaves it on', () => {
    let setups = 0;
    for (const [id, job] of Object.entries(parsed.jobs)) {
      for (const step of job!.steps) {
        expect(step.uses ?? '', id).not.toMatch(/^actions\/cache/);
        if (step.uses?.startsWith('actions/setup-node@')) {
          setups += 1;
          expect(step.with, `${id}: ${step.name}`).toEqual({ 'node-version': '22', 'package-manager-cache': false });
        }
      }
    }
    expect(setups).toBe(4);
  });

  it('runs the application only in the job that cannot write', () => {
    const appendRuns = parsed.jobs['history-append']!.steps.map((step) => step.run ?? '').join('\n');
    const scanRuns = parsed.jobs['history-scan']!.steps.map((step) => step.run ?? '').join('\n');

    expect(scanRuns).toContain('npm run dev');
    expect(scanRuns).toContain('history record --out usabl-history-record.json');
    expect(appendRuns).not.toContain('npm run dev');
    expect(appendRuns).not.toContain('npm ci --ignore-scripts');
    expect(appendRuns).toContain('history append "${RECORD_PATH}"');
  });

  it('never forces a push and never persists the token where the application runs', () => {
    expect(USABL_HISTORY_WORKFLOW).not.toMatch(/push[^\n]*(--force|-f\b|\+refs\/heads\/usabl)/);
    const scanCheckouts = parsed.jobs['history-scan']!.steps.filter((step) => step.uses?.startsWith('actions/checkout'));
    for (const step of scanCheckouts) {
      expect(step.with?.['persist-credentials']).toBe(false);
    }
  });

  it('removes checkout credentials before downloading the history artifacts', () => {
    const steps = parsed.jobs['history-append']!.steps;
    const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['persist-credentials']).toBe(false);
    expect(steps.filter((step) => step.env?.HISTORY_TOKEN)).toEqual([steps.at(-1)]);
    expect(steps.at(-1)?.env?.HISTORY_TOKEN).toBe('${{ github.token }}');
  });

  it('passes the token to Git only for the history fetch and push, including a retry', () => {
    const run = parsed.jobs['history-append']!.steps.at(-1)!.run!;
    const check = ENGINE_CHECK.replace(/^ {10}/gm, '');
    expect(run).toContain(check);
    // Run the generated shell with stand-ins for the digest check, Git and the engine.
    const script = `
      set -eu
      tries=0
      git() {
        test "$HISTORY_TOKEN" = fixture || exit 10
        [[ "$*" != *fixture* ]] || exit 12
        [[ "$4" = credential.https://example.test.helper=* ]] || exit 13
        while [ "$1" = -c ]; do shift 2; done
        echo "$*"
        if [ "$1" = push ]; then
          tries=$((tries + 1))
          test "$tries" = 2
        fi
      }
      node() {
        test -z "$(printenv HISTORY_TOKEN writer_secret || true)" || exit 11
        echo "engine $2 $3"
      }
      ${run.replace(check, ':')}
    `;
    const output = execFileSync('bash', ['-c', script], {
      env: { PATH: process.env.PATH, HISTORY_TOKEN: 'fixture', GITHUB_SERVER_URL: 'https://example.test', RUNNER_TEMP: '/tmp', RECORD_PATH: 'record' },
      encoding: 'utf8',
    });
    expect(output.trim().split('\n').filter((line) => !line.startsWith('push attempt'))).toEqual(
      Array(2).fill([
        'fetch --no-tags origin +refs/heads/usabl/history:refs/remotes/origin/usabl/history',
        'engine history append',
        'push origin refs/heads/usabl/history:refs/heads/usabl/history',
      ]).flat(),
    );
  });

  it('carries the engine pin sentinel the same number of times as the gate', () => {
    expect(countDraftEngineRefLines(USABL_HISTORY_WORKFLOW)).toBe(EXPECTED_ENGINE_REF_LINES);
  });
});

describe('installCi', () => {
  it('writes the gate and the history workflow, and names the one permission', async () => {
    const fs = memoryFs({});
    const result = await installCi(fs);

    expect(result.exitCode).toBe(0);
    expect(result.action).toBe('written');
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(USABL_GATE_WORKFLOW);
    expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(USABL_HISTORY_WORKFLOW);
    expect(result.message).toContain(USABL_HISTORY_WORKFLOW_PATH);
    expect(result.message).toContain('contents: write');
    expect(result.message).toContain('applies to the repository');
    expect(result.message).toContain('Protect other branches and tags separately');
    expect(result.message).not.toContain('keep that write on the history branch only');
  });

  it('is a no-op on a second run', async () => {
    const fs = memoryFs({});
    await installCi(fs);

    const second = await installCi(fs);

    expect(second).toMatchObject({ exitCode: 0, action: 'already-wired' });
  });

  it('refuses a hand-tuned history workflow without touching it, and still writes the gate', async () => {
    const tuned = USABL_HISTORY_WORKFLOW.replace('"17 6 * * *"', '"0 0 * * *"');
    const fs = memoryFs({ [USABL_HISTORY_WORKFLOW_PATH]: tuned });

    const result = await installCi(fs);

    expect(result.exitCode).toBe(2);
    expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(tuned);
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(USABL_GATE_WORKFLOW);
  });
});

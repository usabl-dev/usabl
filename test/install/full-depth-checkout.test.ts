/**
 * The generated workflows check out the app with its full history wherever usabl reads the debt
 * history. In a shallow clone with a usabl/history branch, git cannot list every commit of main, so
 * usabl cannot tell which history records apply, and the check ends as a coverage gap. A generated
 * workflow that checked out with a short depth would make every pull request that shows accepted
 * debt a gap, so this pins fetch-depth 0 on those checkouts.
 */
import { createHash } from 'node:crypto';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import type { EnginePin } from '../../src/install/build-info.js';
import {
  classifyDocsGateWorkflow,
  classifyGateWorkflow,
  docsGateWorkflowFor,
  earlierForm,
  gateWorkflowFor,
  LATEST_GATE_TEXT,
  pinEngineRef,
} from '../../src/install/ci.js';
import { installDocsCi } from '../../src/install/docs-ci.js';
import { historyWorkflow, installCi } from '../../src/install/history-ci.js';
import { NO_GIT } from '../../src/install/repo-git.js';

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Workflow {
  jobs: Record<string, { steps?: Step[] }>;
}

function jobsOf(text: string): Record<string, Step[]> {
  const parsed = load(text) as Workflow;
  return Object.fromEntries(Object.entries(parsed.jobs).map(([id, job]) => [id, job.steps ?? []]));
}

// A job reads the debt history when it runs the engine's check, the scan or append that writes a
// record of main, or usabl debt.
function readsHistory(steps: readonly Step[]): boolean {
  return steps.some((step) => /dist\/cli\.js"? (check|history|debt)\b/u.test(step.run ?? ''));
}

// The app checkouts of a job: every checkout but the engine's own repository.
function appCheckouts(steps: readonly Step[]): Step[] {
  return steps.filter((step) => (step.uses ?? '').startsWith('actions/checkout@') && step.with?.['repository'] === undefined);
}

const BASE_FETCH_STEP = 'Fetch the trusted base commit when absent';

// The docs gate's judge runs check and reads the debt history the same way as the gate's, with the
// same base fetch, so it is held to the same rule.
const WORKFLOWS: Array<[string, string]> = [
  ['the gate workflow', gateWorkflowFor('main')],
  ['the gate workflow with submodules', gateWorkflowFor('main', true)],
  ['the docs gate workflow', docsGateWorkflowFor('main')],
  ['the docs gate workflow with submodules', docsGateWorkflowFor('main', true)],
  ['the history workflow', historyWorkflow('main')],
  ['the history workflow with submodules', historyWorkflow('main', true)],
];

describe('the generated workflows check out the full history where usabl reads the debt history', () => {
  for (const [name, text] of WORKFLOWS) {
    it(name, () => {
      const jobs = Object.entries(jobsOf(text)).filter(([, steps]) => readsHistory(steps));
      expect(jobs.length).toBeGreaterThan(0);
      for (const [id, steps] of jobs) {
        const checkouts = appCheckouts(steps);
        expect(checkouts.length, id).toBeGreaterThan(0);
        for (const checkout of checkouts) {
          expect(checkout.with?.['fetch-depth'], `${id}: ${checkout.name ?? 'checkout'}`).toBe(0);
          expect(checkout.with?.['filter'], `${id}: ${checkout.name ?? 'checkout'}`).toBeUndefined();
        }
        for (const step of steps) {
          // No step makes the clone shallow after the checkout. The judge fetches the base commit
          // only when the full clone does not hold it, as when the base branch was rewritten after
          // the event. A fetch with a depth there would make the clone shallow, and the run would
          // end as the shallow clone gap with advice that cannot help, so it has no depth.
          const run = step.run ?? '';
          if (step.name === BASE_FETCH_STEP) {
            expect(run, `${id}: ${BASE_FETCH_STEP}`).toMatch(/if ! git cat-file -e "\$\{BASE_SHA\}\^\{commit\}"[^\n]*\n(?:\s*#[^\n]*\n)*\s*git fetch --no-tags origin "\$\{BASE_SHA\}"\n/u);
          }
          expect(run, `${id}: ${step.name ?? 'step'}`).not.toMatch(/--depth\b|--shallow-|--deepen\b|--unshallow\b/u);
        }
      }
    });
  }

  it('names the judge job and the history scan job among them', () => {
    const gate = Object.entries(jobsOf(gateWorkflowFor('main'))).filter(([, steps]) => readsHistory(steps)).map(([id]) => id);
    const docs = Object.entries(jobsOf(docsGateWorkflowFor('main'))).filter(([, steps]) => readsHistory(steps)).map(([id]) => id);
    const history = Object.entries(jobsOf(historyWorkflow('main'))).filter(([, steps]) => readsHistory(steps)).map(([id]) => id);
    expect(gate).toContain('usabl-scan');
    expect(docs).toContain('usabl-scan');
    expect(history.length).toBeGreaterThanOrEqual(2);
  });

  // The base fetch check above runs only on a step with that name, so each judge must have it.
  it('finds the base fetch step in the judge of the gate and of the docs gate', () => {
    for (const draft of [gateWorkflowFor('main'), docsGateWorkflowFor('main')]) {
      expect(jobsOf(draft)['usabl-scan']?.map((step) => step.name)).toContain(BASE_FETCH_STEP);
    }
  });
});

// The gates before this change fetched a missing base commit with depth 1. That file is usabl's own
// text, so doctor reads it as this draft and install rewrites it, keeps its pin, and says why.
describe('the gate drafts that fetched the base commit with depth 1', () => {
  const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
  const FILLED: EnginePin = { kind: 'filled', sha: '0123456789abcdef0123456789abcdef01234567', version: '0.3.0' };
  const APP = {
    'usabl.config.json': JSON.stringify({ appBaseUrl: 'http://127.0.0.1:9000' }),
    'package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
  };
  const FULL = '            git fetch --no-tags origin "${BASE_SHA}"\n';
  const DEPTH_ONE = '            git fetch --no-tags --depth=1 origin "${BASE_SHA}"\n';
  const SAID =
    'It held the unedited draft an earlier 0.3.0 build wrote. This draft fetches a missing base commit with its full history, so the judge never reads a cut debt history.';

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

  // sha256 of each gate draft main wrote with the depth 1 fetch, with the placeholder pin, for main
  // and another branch, without and with the submodule setting.
  const DEPTH_ONE_DIGESTS: Record<string, string[]> = {
    gate: [
      'be862805b33b440a5c646a418e2b1cf7bb4f0c59c3175d07fe4366c109392849',
      'fb630ac6813658f37727cab87f88b3deb732c8ae4b5c0d14d33a5f8f3846cc75',
      '1ffd0496d45bb9a3fa8837cec3cbb485d5d66c80462f797603206db273601509',
      '04b5024238e892517c654eb084ac56d1c6bcf103aec563f3fbe6895f6a0e72de',
    ],
    docs: [
      '356a25404195bc9ef5d1fcfa2b567174bb0a0b6a5eab209e123c4b503bfd996d',
      '2060a68075516b7566acd16bd013642f615cff8150073a65d17bdf0d21df6020',
      '0a19edd873423482622876f2f21004a7c9b821ba6cf83829ffbdd189caaed874',
      '789dfb4d26c246d98e2c35b685226da860bb7df97358c062e82be9964afc6d89',
    ],
  };
  const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

  it('is byte for byte what main wrote before', () => {
    for (const [kind, draftFor] of [['gate', gateWorkflowFor], ['docs', docsGateWorkflowFor]] as const) {
      const forms = ['main', 'trunk'].flatMap((branch) => [false, true].map((submodules) => earlierForm(draftFor(branch, submodules), LATEST_GATE_TEXT)));
      expect(forms.map(sha256), kind).toEqual(DEPTH_ONE_DIGESTS[kind]);
    }
  });

  const gates = [
    { name: 'the gate', path: '.github/workflows/usabl-gate.yml', draftFor: gateWorkflowFor, classify: classifyGateWorkflow, install: installCi },
    { name: 'the docs gate', path: '.github/workflows/usabl-docs-gate.yml', draftFor: docsGateWorkflowFor, classify: classifyDocsGateWorkflow, install: installDocsCi },
  ];

  for (const gate of gates) {
    it(`${gate.name}: doctor reads it as this draft, and install rewrites it and keeps the pin`, async () => {
      for (const submodules of [false, true]) {
        const current = gate.draftFor('main', submodules);
        expect(current.split(FULL)).toHaveLength(2);
        expect(current).not.toContain('--depth=1');
        // The whole if block as the draft before this change wrote it: one line, with depth 1.
        const block = /( {10}if ! git cat-file -e "\$\{BASE_SHA\}\^\{commit\}" 2> \/dev\/null; then\n)[^]*?( {10}fi\n)/u;
        expect(current).toMatch(block);
        // Changing only the fetch leaves the new log messages. No released draft had that mix.
        const partial = current.replace(block, `$1${DEPTH_ONE}$2`);
        expect(gate.classify(pinEngineRef(partial, OTHER_SHA))).toBe('drifted');
        const previous = earlierForm(current, LATEST_GATE_TEXT);
        expect(previous).toContain(DEPTH_ONE);
        const before = pinEngineRef(previous, OTHER_SHA);
        expect(gate.classify(before)).toBe('wired');
        const fs = memoryFs({ ...APP, ...(submodules ? { '.gitmodules': '[submodule "x"]\n\tpath = x\n\turl = ../x.git\n' } : {}), [gate.path]: before });
        const result = await gate.install(fs, FILLED, NO_GIT);
        expect(result.exitCode).toBe(0);
        expect(fs.store[gate.path]).toBe(pinEngineRef(current, OTHER_SHA));
        expect(result.message).toContain(`Rewrote ${gate.path}. ${SAID} The engine pin ${OTHER_SHA} is kept.`);
      }
    });
  }
});

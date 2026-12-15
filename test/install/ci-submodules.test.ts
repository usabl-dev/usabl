/**
 * When the repository has a .gitmodules file at install time, every checkout step usabl reads from
 * sets up submodules with full history, so a pull request that bumps or adds a submodule is read
 * from both commits it records. Those steps are the judge's head checkout in each gate and the
 * history scan's checkout. Without .gitmodules, every workflow is the same bytes as before. The
 * report says what a private submodule and a fork's .gitmodules mean for the checkout, and no
 * workflow reads a secret by default. A later install rewrites usabl's own unedited draft to the
 * form that fits the repository, keeps a pin someone chose, and still refuses a hand-edited file.
 */
import { createHash } from 'node:crypto';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs, InstallResult } from '../../src/install/index.js';
import type { EnginePin } from '../../src/install/build-info.js';
import {
  classifyDocsGateWorkflow,
  classifyGateWorkflow,
  docsGateWorkflowFor,
  EARLIER_GATE_WORKFLOW,
  earlierForm,
  gateWorkflowFor,
  LATEST_GATE_TEXT,
  pinEngineRef,
  USABL_DOCS_GATE_WORKFLOW,
  USABL_DOCS_GATE_WORKFLOW_PATH,
  USABL_GATE_WORKFLOW,
  USABL_GATE_WORKFLOW_PATH,
} from '../../src/install/ci.js';
import { installDocsCi } from '../../src/install/docs-ci.js';
import {
  classifyHistoryWorkflow,
  historyWorkflow,
  installCi,
  LATEST_HISTORY_TEXT,
  USABL_HISTORY_WORKFLOW,
  USABL_HISTORY_WORKFLOW_PATH,
} from '../../src/install/history-ci.js';
import { branchLines, GATE_BRANCHED } from '../../src/install/workflow-branch.js';
import { fakeGit } from './fake-git.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const FILLED: EnginePin = { kind: 'filled', sha: SHA, version: '0.3.0' };
const CONFIG = JSON.stringify({ appBaseUrl: 'http://127.0.0.1:9000' });
const APP = { 'usabl.config.json': CONFIG, 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }) };
const GITMODULES = '[submodule "lib"]\n\tpath = lib\n\turl = https://github.com/example/lib.git\n';
const WITH_SUBMODULES = { ...APP, '.gitmodules': GITMODULES };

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

interface Step { name?: string; uses?: string; with?: Record<string, unknown> }
interface Workflow { jobs: Record<string, { steps: Step[] }> }

/** Every checkout step in a workflow, as job, step name, and its with: block. */
function checkouts(text: string): Array<{ job: string; name: string; with: Record<string, unknown> }> {
  const parsed = load(text) as Workflow;
  return Object.entries(parsed.jobs).flatMap(([job, { steps }]) =>
    steps.filter((step) => step.uses?.startsWith('actions/checkout@')).map((step) => ({ job, name: step.name ?? '', with: step.with ?? {} })),
  );
}

// The checkout steps usabl reads from: the judge reads the pull request head, and the history scan
// reads and serves the default branch. Each needs full history, so a bump can be read from both
// commits it records.
const READ_BY_USABL = new Set(['usabl-scan: Checkout pull request head as data', 'history-scan: Checkout the default branch']);
// The checkout of the build the judge serves and scans. It needs the same files as the judge's tree
// at the head, or the judge would plan a screen from a file the build never had. It needs only the
// head commit, so it keeps the default depth.
const BUILT_FOR_THE_JUDGE = new Set(['build-app: Checkout pull request head']);
// The others read no submodule file: the engine checkout is usabl itself, the comment reads one
// config file, the policy job reads guarded files as git objects, and the append job writes history.

function expectSubmoduleCheckouts(text: string, readSteps: number): void {
  let seen = 0;
  for (const step of checkouts(text)) {
    const id = `${step.job}: ${step.name}`;
    if (READ_BY_USABL.has(id) || BUILT_FOR_THE_JUDGE.has(id)) {
      seen += 1;
      expect(step.with['submodules'], id).toBe('recursive');
      // Full history in the outer clone, which actions/checkout also uses for each submodule.
      if (READ_BY_USABL.has(id)) expect(step.with['fetch-depth'], id).toBe(0);
      else expect(step.with, id).not.toHaveProperty('fetch-depth');
      expect(step.with['persist-credentials'], id).toBe(false);
      // No token and no key on any of them: a token is the operator's choice, never usabl's.
      expect(step.with, id).not.toHaveProperty('token');
      expect(step.with, id).not.toHaveProperty('ssh-key');
    } else {
      expect(step.with, id).not.toHaveProperty('submodules');
    }
  }
  expect(seen).toBe(readSteps);
}

// The judge's job comment says it references no secret. In the form with submodules, an operator
// may add a token to its checkout for a private submodule, so that line says so instead.
const PLAIN_JUDGE_SECRET_LINE = '    # origins. It references no secret and uses no cache.';

function asPlainJudgeComment(form: string): string {
  const lines = form.split('\n');
  const at = lines.findIndex((line) => line.startsWith('    # origins. It uses no cache.'));
  if (at === -1) return form;
  const end = lines.findIndex((line, index) => index > at && !line.startsWith('    # '));
  return [...lines.slice(0, at), PLAIN_JUDGE_SECRET_LINE, ...lines.slice(end)].join('\n');
}

// The lines a submodule form adds. Taking them out must give the draft without submodules, so the
// two forms differ only by the submodule setting and its comment.
function withoutAddedLines(form: string, plain: string): string {
  const plainLines = plain.split('\n');
  const out: string[] = [];
  let i = 0;
  for (const line of form.split('\n')) {
    if (line === plainLines[i]) {
      out.push(line);
      i += 1;
    }
  }
  return out.join('\n');
}

// The run's own token, which the policy job already reads, is the only secret any draft names.
function secretsIn(text: string): string[] {
  return text.match(/secrets\.[A-Za-z0-9_]+/g) ?? [];
}

// The note, word for word as the owner set it. Only the list of checkouts changes: the docs gate
// has no history scan, and a refused file's checkouts are left out.
const noteFor = (checkouts: string): string =>
  `This repository has submodules, so the CI checkouts usabl reads (${checkouts}) now set submodules: recursive, with no token. ` +
  'A private submodule fails these checkouts and keeps the gate red. usabl never adds a token, because build-app runs pull request code. ' +
  'Before you add one by hand, read "Submodules" in docs/guides/ci-gate.md.';

function expectNote(result: InstallResult, checkouts = 'build-app, usabl-scan, history-scan'): void {
  expect(result.message.split('\n')).toContain(noteFor(checkouts));
}

// sha256 of the drafts without submodules as main wrote them before submodules were set up, with
// each later change made on purpose. A repository without a .gitmodules file must get exactly these
// bytes. A later change that edits a draft on purpose updates these digests in that change. The two
// gate digests changed when the Enforce accessibility step began to name what holds the merge, and
// again when the verdict step grouped its outputs into one redirect; previous-draft.test.ts holds
// the digests from before the first of those changes. Every digest changed again when every job got
// a time limit, and again when each limit began to test the variable's first character;
// workflow-timeouts.test.ts holds the digests from before the limits.
const MAIN_DRAFT_DIGESTS = {
  main: {
    gate: 'be862805b33b440a5c646a418e2b1cf7bb4f0c59c3175d07fe4366c109392849',
    docs: '356a25404195bc9ef5d1fcfa2b567174bb0a0b6a5eab209e123c4b503bfd996d',
    history: '162b569cbfc715833b596cb23f1d3772a42fe1eb4352340be501e82fb0ea4272',
  },
  trunk: {
    gate: '1ffd0496d45bb9a3fa8837cec3cbb485d5d66c80462f797603206db273601509',
    docs: '0a19edd873423482622876f2f21004a7c9b821ba6cf83829ffbdd189caaed874',
    history: '239b0352b17c6a0ea0a51428c070132126de42a0c1a2a4c627009989da9e5b78',
  },
} as const;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('install --ci without a .gitmodules file', () => {
  it('writes the gate and the history workflow byte for byte as before, with no submodule setting and no note', async () => {
    const fs = memoryFs(APP);
    const result = await installCi(fs, FILLED, fakeGit('main'));
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(USABL_GATE_WORKFLOW, SHA));
    expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(pinEngineRef(USABL_HISTORY_WORKFLOW, SHA));
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).not.toContain('submodules');
    expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).not.toContain('submodules');
    expect(result.message).not.toContain('This repository has submodules');
  });

  it('writes the docs gate byte for byte as before', async () => {
    const fs = memoryFs(APP);
    const result = await installDocsCi(fs, FILLED, fakeGit('main'));
    expect(fs.store[USABL_DOCS_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(USABL_DOCS_GATE_WORKFLOW, SHA));
    expect(result.message).not.toContain('This repository has submodules');
  });

  it('keeps every draft without submodules byte for byte as main wrote it', () => {
    for (const branch of ['main', 'trunk'] as const) {
      // The gates gained the full fetch of a missing base commit. Everything else is the bytes main wrote.
      expect(sha256(earlierForm(gateWorkflowFor(branch), LATEST_GATE_TEXT)), branch).toBe(MAIN_DRAFT_DIGESTS[branch].gate);
      expect(sha256(earlierForm(docsGateWorkflowFor(branch), LATEST_GATE_TEXT)), branch).toBe(MAIN_DRAFT_DIGESTS[branch].docs);
      // The history draft gained the overdue-debt job. Everything else is the bytes main wrote.
      expect(sha256(earlierForm(historyWorkflow(branch), LATEST_HISTORY_TEXT)), branch).toBe(MAIN_DRAFT_DIGESTS[branch].history);
    }
  });

  it('keeps the draft constants and the default drafts the same', () => {
    expect(gateWorkflowFor('main')).toBe(USABL_GATE_WORKFLOW);
    expect(historyWorkflow('main')).toBe(USABL_HISTORY_WORKFLOW);
    expect(docsGateWorkflowFor('main')).toBe(USABL_DOCS_GATE_WORKFLOW);
    expect(gateWorkflowFor('main', false)).toBe(USABL_GATE_WORKFLOW);
    expect(historyWorkflow('main', false)).toBe(USABL_HISTORY_WORKFLOW);
    expect(docsGateWorkflowFor('main', false)).toBe(USABL_DOCS_GATE_WORKFLOW);
  });
});

describe('install --ci with a .gitmodules file', () => {
  it('sets submodules: recursive with full history on the checkouts usabl reads, and on no other', async () => {
    const fs = memoryFs(WITH_SUBMODULES);
    const result = await installCi(fs, FILLED, fakeGit('main'));
    expect(result.exitCode).toBe(0);
    expectSubmoduleCheckouts(fs.store[USABL_GATE_WORKFLOW_PATH] ?? '', 2);
    expectSubmoduleCheckouts(fs.store[USABL_HISTORY_WORKFLOW_PATH] ?? '', 1);
  });

  it('changes nothing else: the files are the drafts without submodules plus the added lines', async () => {
    const fs = memoryFs(WITH_SUBMODULES);
    await installCi(fs, FILLED, fakeGit('main'));
    const gate = fs.store[USABL_GATE_WORKFLOW_PATH] ?? '';
    const history = fs.store[USABL_HISTORY_WORKFLOW_PATH] ?? '';
    expect(gate).not.toBe(pinEngineRef(USABL_GATE_WORKFLOW, SHA));
    expect(withoutAddedLines(asPlainJudgeComment(gate), pinEngineRef(USABL_GATE_WORKFLOW, SHA))).toBe(pinEngineRef(USABL_GATE_WORKFLOW, SHA));
    expect(withoutAddedLines(history, pinEngineRef(USABL_HISTORY_WORKFLOW, SHA))).toBe(pinEngineRef(USABL_HISTORY_WORKFLOW, SHA));
    expect(gate).toBe(pinEngineRef(gateWorkflowFor('main', true), SHA));
    expect(history).toBe(pinEngineRef(historyWorkflow('main', true), SHA));
  });

  it('does not say the judge references no secret, since a token may be added for a private submodule', async () => {
    const fs = memoryFs(WITH_SUBMODULES);
    await installCi(fs, FILLED, fakeGit('main'));
    const gate = fs.store[USABL_GATE_WORKFLOW_PATH] ?? '';
    expect(gate).not.toContain(PLAIN_JUDGE_SECRET_LINE);
    expect(gate).toContain('    # origins. It uses no cache.');
    expect(gate).toMatch(/unless[^\n]*\n {4}# [^\n]*private submodule/u);
    expect(USABL_GATE_WORKFLOW).toContain(PLAIN_JUDGE_SECRET_LINE);
  });

  it('reads no secret beyond the ones the drafts without submodules read', async () => {
    const fs = memoryFs(WITH_SUBMODULES);
    await installCi(fs, FILLED, fakeGit('main'));
    expect(secretsIn(fs.store[USABL_GATE_WORKFLOW_PATH] ?? '')).toEqual(['secrets.GITHUB_TOKEN']);
    expect(secretsIn(fs.store[USABL_HISTORY_WORKFLOW_PATH] ?? '')).toEqual([]);
  });

  it('prints the short note on submodules, a private submodule and a hand-added token', async () => {
    const result = await installCi(memoryFs(WITH_SUBMODULES), FILLED, fakeGit('main'));
    expectNote(result);
  });

  it('keeps the branch lines where they are, so the branch steps name the right lines', () => {
    expect(branchLines(GATE_BRANCHED, 'trunk')).toEqual(
      gateWorkflowFor('trunk', true)
        .split('\n')
        .flatMap((line, index) => (line === gateWorkflowFor('x', true).split('\n')[index] ? [] : [index + 1])),
    );
  });

  it('sets it on the docs gate judge checkout too, with the note', async () => {
    const fs = memoryFs(WITH_SUBMODULES);
    const result = await installDocsCi(fs, FILLED, fakeGit('main'));
    const docs = fs.store[USABL_DOCS_GATE_WORKFLOW_PATH] ?? '';
    expectSubmoduleCheckouts(docs, 2);
    expect(withoutAddedLines(asPlainJudgeComment(docs), pinEngineRef(USABL_DOCS_GATE_WORKFLOW, SHA))).toBe(
      pinEngineRef(USABL_DOCS_GATE_WORKFLOW, SHA),
    );
    expect(secretsIn(docs)).toEqual(['secrets.GITHUB_TOKEN']);
    expectNote(result, 'build-app, usabl-scan');
  });
});

describe('a later install --ci', () => {
  it('rewrites the unedited draft without submodules once the repository has a .gitmodules file, and keeps its pin', async () => {
    const fs = memoryFs({
      ...WITH_SUBMODULES,
      [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(USABL_GATE_WORKFLOW, OTHER_SHA),
      [USABL_HISTORY_WORKFLOW_PATH]: USABL_HISTORY_WORKFLOW,
    });
    const result = await installCi(fs, FILLED, fakeGit('main'));
    expect(result.exitCode).toBe(0);
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('main', true), OTHER_SHA));
    expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(pinEngineRef(historyWorkflow('main', true), SHA));
    expect(result.message).toContain(`Rewrote ${USABL_GATE_WORKFLOW_PATH}.`);
    expect(result.message).toContain(`The engine pin ${OTHER_SHA} is kept.`);
    expect(result.message).toContain('so the checkout steps usabl reads or builds from now set up submodules.');
    expectNote(result);
  });

  it('leaves the checkouts of a refused file out of the note', async () => {
    const edited = pinEngineRef(USABL_GATE_WORKFLOW, OTHER_SHA).replace('runs-on: ubuntu-latest', 'runs-on: self-hosted');
    const result = await installCi(memoryFs({ ...WITH_SUBMODULES, [USABL_GATE_WORKFLOW_PATH]: edited }), FILLED, fakeGit('main'));
    expect(result.exitCode).toBe(2);
    expectNote(result, 'history-scan');
  });

  it('keeps a branch the file names when it rewrites it', async () => {
    const fs = memoryFs({ ...WITH_SUBMODULES, [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(gateWorkflowFor('trunk'), OTHER_SHA) });
    await installCi(fs, FILLED, fakeGit('main'));
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('trunk', true), OTHER_SHA));
  });

  it('rewrites an earlier 0.3.0 draft to the form with submodules', async () => {
    const fs = memoryFs({ ...WITH_SUBMODULES, [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(EARLIER_GATE_WORKFLOW, OTHER_SHA) });
    await installCi(fs, FILLED, fakeGit('main'));
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('main', true), OTHER_SHA));
  });

  it('leaves the form with submodules alone while the repository has a .gitmodules file', async () => {
    const gate = pinEngineRef(gateWorkflowFor('trunk', true), OTHER_SHA);
    const history = pinEngineRef(historyWorkflow('trunk', true), OTHER_SHA);
    const fs = memoryFs({ ...WITH_SUBMODULES, [USABL_GATE_WORKFLOW_PATH]: gate, [USABL_HISTORY_WORKFLOW_PATH]: history });
    const result = await installCi(fs, FILLED, fakeGit('main'));
    expect(result.action).toBe('already-wired');
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(gate);
    expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(history);
  });

  it('rewrites the form with submodules back once the repository has no .gitmodules file', async () => {
    const fs = memoryFs({ ...APP, [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(gateWorkflowFor('main', true), OTHER_SHA) });
    const result = await installCi(fs, FILLED, fakeGit('main'));
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(USABL_GATE_WORKFLOW, OTHER_SHA));
    expect(result.message).toContain(`The engine pin ${OTHER_SHA} is kept.`);
    expect(result.message).not.toContain('This repository has submodules');
  });

  it('still refuses a hand-edited workflow, in either form, and leaves it as it was', async () => {
    for (const form of [USABL_GATE_WORKFLOW, gateWorkflowFor('main', true)]) {
      const edited = pinEngineRef(form, OTHER_SHA).replace('runs-on: ubuntu-latest', 'runs-on: self-hosted');
      const fs = memoryFs({ ...WITH_SUBMODULES, [USABL_GATE_WORKFLOW_PATH]: edited });
      const result = await installCi(fs, FILLED, fakeGit('main'));
      expect(result.exitCode).toBe(2);
      expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(edited);
    }
  });

  it('rewrites the docs gate the same way', async () => {
    const fs = memoryFs({ ...WITH_SUBMODULES, [USABL_DOCS_GATE_WORKFLOW_PATH]: pinEngineRef(USABL_DOCS_GATE_WORKFLOW, OTHER_SHA) });
    await installDocsCi(fs, FILLED, fakeGit('main'));
    expect(fs.store[USABL_DOCS_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(docsGateWorkflowFor('main', true), OTHER_SHA));
  });
});

describe('usabl doctor', () => {
  it('reads either form as wired when pinned, and as unpinned with the placeholder', () => {
    expect(classifyGateWorkflow(pinEngineRef(gateWorkflowFor('trunk', true), SHA))).toBe('wired');
    expect(classifyGateWorkflow(gateWorkflowFor('trunk', true))).toBe('unpinned');
    expect(classifyHistoryWorkflow(pinEngineRef(historyWorkflow('trunk', true), SHA))).toBe('wired');
    expect(classifyDocsGateWorkflow(pinEngineRef(docsGateWorkflowFor('trunk', true), SHA))).toBe('wired');
    expect(classifyGateWorkflow(pinEngineRef(USABL_GATE_WORKFLOW, SHA))).toBe('wired');
  });

  it('reads a form with submodules that was edited as drifted', () => {
    const edited = pinEngineRef(gateWorkflowFor('main', true), SHA).replace('submodules: recursive', 'submodules: true');
    expect(classifyGateWorkflow(edited)).toBe('drifted');
  });
});

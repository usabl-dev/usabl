/**
 * `usabl install --ci` keeps an engine pin a file already held. The report then names the build
 * commit only for the files that hold it, and says which pin each rewritten file kept. An engine
 * from before the overdue debt policy drops debtPolicy without an error and has no
 * `usabl debt overdue`. Each effect belongs to one file. A gate that kept an older pin does not
 * apply the policy, so its line is there only when the policy is on. The history workflow's
 * overdue-debt job fails with an older pin whether the policy is on or off.
 */
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import type { EnginePin } from '../../src/install/build-info.js';
import {
  docsGateWorkflowFor,
  earlierForm,
  engineRefLineNumber,
  gateWorkflowFor,
  LATEST_GATE_TEXT,
  pinEngineRef,
  USABL_DOCS_GATE_WORKFLOW_PATH,
  USABL_GATE_WORKFLOW_PATH,
} from '../../src/install/ci.js';
import { historyWorkflow, installCi, LATEST_HISTORY_TEXT, USABL_HISTORY_WORKFLOW_PATH } from '../../src/install/history-ci.js';
import { installDocsCi } from '../../src/install/docs-ci.js';
import { NO_GIT } from '../../src/install/repo-git.js';
import { setDebtPolicy } from '../../src/history/policy.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const FILLED: EnginePin = { kind: 'filled', sha: SHA, version: '0.3.0' };
const DIRTY: EnginePin = { kind: 'placeholder', reason: 'this usabl was built outside git' };

const APP_BASE = { appBaseUrl: 'http://127.0.0.1:9000' };
const app = (config: object): Record<string, string> => ({
  'usabl.config.json': JSON.stringify(config),
  'package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
});
const WITHOUT_POLICY = app(APP_BASE);
const WITH_POLICY = app({ ...APP_BASE, debtPolicy: { enforce: true, maxAgeDays: 90 } });

// The drafts the build before the latest change wrote. Install rewrites each, unedited, to this
// draft and keeps the pin it held.
const PREVIOUS_GATE = earlierForm(gateWorkflowFor('main'), LATEST_GATE_TEXT);
const PREVIOUS_DOCS_GATE = earlierForm(docsGateWorkflowFor('main'), LATEST_GATE_TEXT);
const PREVIOUS_HISTORY = earlierForm(historyWorkflow('main'), LATEST_HISTORY_TEXT);

const BUILD_PIN_NOTE = `The engine is pinned to usabl-dev/usabl commit ${SHA}, the commit this usabl 0.3.0 was built from.`;
const keptNote = (path: string, draft: string): string =>
  `${path} keeps the engine pin ${OTHER_SHA}, which is not ${SHA}, the commit this usabl 0.3.0 was built from. To move it, edit line ${engineRefLineNumber(draft)}.`;
// The sentence the report used to print for every file that kept a pin. Each half is true of one
// file only: the gate applies the policy, and only the history workflow runs the overdue-debt job.
const JOINED_CAUSE = 'and it has no usabl debt overdue command, so the overdue-debt job fails';
const OLDER_ENGINE = 'An older engine drops debtPolicy without an error, so that gate does not apply the policy while the local CLI and the Stop hook do.';
// What a gate that kept a pin says when the policy is on.
const gatePolicyNote = (path: string): string =>
  `The overdue debt policy in usabl.config.json is on, and the judge in ${path} applies it only with an engine at ${SHA}, the commit this usabl 0.3.0 was built from, or a later commit. ${OLDER_ENGINE} If the pin in ${path} is older, move it to ${SHA} or a later commit.`;
// What the history workflow says when it kept a pin, with the policy on or off.
const OVERDUE_JOB_FAILS =
  'runs usabl debt overdue, which an engine from before this version of usabl does not have. With an older pin, that job fails after each scan of the default branch, whether the overdue debt policy is on or off.';
const overdueJobNote = (path: string): string =>
  `The overdue-debt job in ${path} ${OVERDUE_JOB_FAILS} If the pin in ${path} is older, move it to ${SHA}, the commit this usabl 0.3.0 was built from, or a later commit.`;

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

describe('install with a kept engine pin', () => {
  it('names the build commit for no file that kept another pin, and says which pin each kept', async () => {
    const fs = memoryFs({
      ...WITHOUT_POLICY,
      [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_GATE, OTHER_SHA),
      [USABL_HISTORY_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_HISTORY, OTHER_SHA),
    });

    const result = await installCi(fs, FILLED, NO_GIT);

    expect(result.exitCode).toBe(0);
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('main'), OTHER_SHA));
    expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(pinEngineRef(historyWorkflow('main'), OTHER_SHA));
    expect(result.message).not.toContain(`pinned to usabl-dev/usabl commit ${SHA}`);
    expect(result.message).toContain(keptNote(USABL_GATE_WORKFLOW_PATH, gateWorkflowFor('main')));
    expect(result.message).toContain(keptNote(USABL_HISTORY_WORKFLOW_PATH, historyWorkflow('main')));
    expect(result.message).not.toContain('debtPolicy');
  });

  it('says the gate does not apply the policy and the overdue-debt job fails, each of its own file, when the policy is on', async () => {
    const fs = memoryFs({
      ...WITH_POLICY,
      [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_GATE, OTHER_SHA),
      [USABL_HISTORY_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_HISTORY, OTHER_SHA),
    });

    const result = await installCi(fs, FILLED, NO_GIT);

    expect(result.message).toContain(keptNote(USABL_GATE_WORKFLOW_PATH, gateWorkflowFor('main')));
    expect(result.message).toContain(gatePolicyNote(USABL_GATE_WORKFLOW_PATH));
    expect(result.message).toContain(overdueJobNote(USABL_HISTORY_WORKFLOW_PATH));
    expect(result.message).not.toContain(`judge in ${USABL_HISTORY_WORKFLOW_PATH}`);
    expect(result.message).not.toContain(`overdue-debt job in ${USABL_GATE_WORKFLOW_PATH}`);
    expect(result.message).not.toContain(JOINED_CAUSE);
    expect(result.message).not.toContain(`pinned to usabl-dev/usabl commit ${SHA}`);
  });

  it('names the build commit for a rewritten pin, and adds no policy line', async () => {
    // An unpinned earlier draft, a file written fresh, and a file whose kept pin is the build commit
    // all hold the build commit, so the note is the one it always was.
    const cases: Record<string, string>[] = [
      { [USABL_GATE_WORKFLOW_PATH]: PREVIOUS_GATE, [USABL_HISTORY_WORKFLOW_PATH]: PREVIOUS_HISTORY },
      {},
      { [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_GATE, SHA), [USABL_HISTORY_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_HISTORY, SHA) },
    ];
    for (const files of cases) {
      const fs = memoryFs({ ...WITH_POLICY, ...files });

      const result = await installCi(fs, FILLED, NO_GIT);

      expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('main'), SHA));
      expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(pinEngineRef(historyWorkflow('main'), SHA));
      expect(result.message).toContain(BUILD_PIN_NOTE);
      expect(result.message).not.toContain('keeps the engine pin');
      expect(result.message).not.toContain('sets debtPolicy');
      expect(result.message).not.toContain('applies it only with an engine');
      expect(result.message).not.toContain('runs usabl debt overdue');
    }
  });

  it('names the build commit only for the file that holds it when the other kept its pin', async () => {
    // The gate is this draft pinned to another commit, so it is left alone, and its own line says
    // which commit it holds. The history workflow is written fresh with the build commit.
    const fs = memoryFs({ ...WITH_POLICY, [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(gateWorkflowFor('main'), OTHER_SHA) });

    const result = await installCi(fs, FILLED, NO_GIT);

    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('main'), OTHER_SHA));
    expect(result.message).toContain(`${USABL_GATE_WORKFLOW_PATH} already matches the usabl draft, pinned to engine commit ${OTHER_SHA}. No change.`);
    expect(result.message).not.toContain(BUILD_PIN_NOTE);
    expect(result.message).toContain(
      `The engine in ${USABL_HISTORY_WORKFLOW_PATH} is pinned to usabl-dev/usabl commit ${SHA}, the commit this usabl 0.3.0 was built from.`,
    );
    expect(result.message).toContain(gatePolicyNote(USABL_GATE_WORKFLOW_PATH));
    // The history workflow holds the build commit, so its overdue-debt job has the command.
    expect(result.message).not.toContain('runs usabl debt overdue');
    expect(result.message).not.toContain(JOINED_CAUSE);
  });

  it('says the same of a file left alone when nothing is written', async () => {
    const fs = memoryFs({
      ...WITH_POLICY,
      [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(gateWorkflowFor('main'), OTHER_SHA),
      [USABL_HISTORY_WORKFLOW_PATH]: pinEngineRef(historyWorkflow('main'), OTHER_SHA),
    });

    const result = await installCi(fs, FILLED, NO_GIT);

    expect(result.action).toBe('already-wired');
    expect(result.message).toContain(gatePolicyNote(USABL_GATE_WORKFLOW_PATH));
    expect(result.message).toContain(overdueJobNote(USABL_HISTORY_WORKFLOW_PATH));
    expect(result.message).not.toContain(JOINED_CAUSE);
  });

  it('says the policy part for the docs gate, which has no overdue-debt job', async () => {
    const fs = memoryFs({ ...WITH_POLICY, [USABL_DOCS_GATE_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_DOCS_GATE, OTHER_SHA) });

    const result = await installDocsCi(fs, FILLED, NO_GIT);

    expect(fs.store[USABL_DOCS_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(docsGateWorkflowFor('main'), OTHER_SHA));
    expect(result.message).toContain(keptNote(USABL_DOCS_GATE_WORKFLOW_PATH, docsGateWorkflowFor('main')));
    expect(result.message).toContain(gatePolicyNote(USABL_DOCS_GATE_WORKFLOW_PATH));
    expect(result.message).not.toContain('overdue-debt');
    expect(result.message).not.toContain(BUILD_PIN_NOTE);
  });

  it('says the kept pin needs this version or later when this usabl has no build commit', async () => {
    const files = {
      [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_GATE, OTHER_SHA),
      [USABL_HISTORY_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_HISTORY, OTHER_SHA),
    };

    const withPolicy = await installCi(memoryFs({ ...WITH_POLICY, ...files }), DIRTY, NO_GIT);
    const withoutPolicy = await installCi(memoryFs({ ...WITHOUT_POLICY, ...files }), DIRTY, NO_GIT);

    expect(withPolicy.message).toContain(
      `The overdue debt policy in usabl.config.json is on, and the judge in ${USABL_GATE_WORKFLOW_PATH} applies it only with an engine from this version of usabl or later. ${OLDER_ENGINE} ` +
        `If the pin in ${USABL_GATE_WORKFLOW_PATH} is older, move it to a usabl-dev/usabl commit from this version or later.`,
    );
    expect(withPolicy.message).toContain(
      `The overdue-debt job in ${USABL_HISTORY_WORKFLOW_PATH} ${OVERDUE_JOB_FAILS} ` +
        `If the pin in ${USABL_HISTORY_WORKFLOW_PATH} is older, move it to a usabl-dev/usabl commit from this version or later.`,
    );
    expect(withPolicy.message).not.toContain(JOINED_CAUSE);
    expect(withoutPolicy.message).not.toContain('debtPolicy');
    expect(withoutPolicy.message).not.toContain('keeps the engine pin');
  });
});

describe('install with a kept engine pin, file by file', () => {
  const KEPT_GATE = pinEngineRef(PREVIOUS_GATE, OTHER_SHA);
  const KEPT_HISTORY = pinEngineRef(PREVIOUS_HISTORY, OTHER_SHA);
  const NOT_APPLIED = 'does not apply the policy';

  it('says nothing about the policy after usabl debt policy off, which keeps the key with enforce false', async () => {
    const full = {
      ...APP_BASE,
      uiFileGlobs: ['src/**'],
      discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
      surfaces: [],
      guardedPaths: ['usabl.config.json'],
      debtPolicy: { enforce: true, maxAgeDays: 90 },
    };
    const off = setDebtPolicy(`${JSON.stringify(full, null, 2)}\n`, false);
    if (off.kind !== 'changed') throw new Error('the policy did not turn off');
    expect(JSON.parse(off.text).debtPolicy).toEqual({ enforce: false, maxAgeDays: 90 });
    const fs = memoryFs({ ...app({}), 'usabl.config.json': off.text, [USABL_GATE_WORKFLOW_PATH]: KEPT_GATE, [USABL_HISTORY_WORKFLOW_PATH]: KEPT_HISTORY });

    const result = await installCi(fs, FILLED, NO_GIT);

    expect(result.message).toContain(keptNote(USABL_GATE_WORKFLOW_PATH, gateWorkflowFor('main')));
    expect(result.message).not.toContain(NOT_APPLIED);
    expect(result.message).not.toContain('applies it only with an engine');
    // The overdue-debt job runs whether the policy is on or off, so its line stays.
    expect(result.message).toContain(overdueJobNote(USABL_HISTORY_WORKFLOW_PATH));
  });

  it('gives only the gate line when only the gate kept a pin', async () => {
    // The gate is an earlier draft that kept its pin. The history workflow is written fresh with the
    // build commit, so its overdue-debt job has the command and nothing about it fails.
    const fs = memoryFs({ ...WITH_POLICY, [USABL_GATE_WORKFLOW_PATH]: KEPT_GATE });

    const result = await installCi(fs, FILLED, NO_GIT);

    expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(pinEngineRef(historyWorkflow('main'), SHA));
    expect(result.message).toContain(keptNote(USABL_GATE_WORKFLOW_PATH, gateWorkflowFor('main')));
    expect(result.message).toContain(gatePolicyNote(USABL_GATE_WORKFLOW_PATH));
    expect(result.message).not.toContain('runs usabl debt overdue');
    expect(result.message).not.toContain(JOINED_CAUSE);
  });

  it('gives only the history line when only the history workflow kept a pin', async () => {
    // The gate is written fresh with the build commit, so it applies the policy.
    const fs = memoryFs({ ...WITH_POLICY, [USABL_HISTORY_WORKFLOW_PATH]: KEPT_HISTORY });

    const result = await installCi(fs, FILLED, NO_GIT);

    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('main'), SHA));
    expect(result.message).toContain(keptNote(USABL_HISTORY_WORKFLOW_PATH, historyWorkflow('main')));
    expect(result.message).toContain(overdueJobNote(USABL_HISTORY_WORKFLOW_PATH));
    expect(result.message).not.toContain(NOT_APPLIED);
    expect(result.message).not.toContain('applies it only with an engine');
  });

  it('says nothing about the policy for the docs gate when the policy is off', async () => {
    for (const config of [WITHOUT_POLICY, app({ ...APP_BASE, debtPolicy: { enforce: false } })]) {
      const fs = memoryFs({ ...config, [USABL_DOCS_GATE_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_DOCS_GATE, OTHER_SHA) });

      const result = await installDocsCi(fs, FILLED, NO_GIT);

      expect(result.message).toContain(keptNote(USABL_DOCS_GATE_WORKFLOW_PATH, docsGateWorkflowFor('main')));
      expect(result.message).not.toContain(NOT_APPLIED);
      expect(result.message).not.toContain('overdue-debt');
    }
  });

  it('says the overdue-debt job fails with a kept history pin when the policy is off or absent', async () => {
    for (const config of [WITHOUT_POLICY, app({ ...APP_BASE, debtPolicy: { enforce: false } })]) {
      // Rewritten from an earlier draft, and left alone as this draft pinned to another commit.
      for (const history of [KEPT_HISTORY, pinEngineRef(historyWorkflow('main'), OTHER_SHA)]) {
        const fs = memoryFs({ ...config, [USABL_HISTORY_WORKFLOW_PATH]: history });

        const result = await installCi(fs, FILLED, NO_GIT);

        expect(result.message).toContain(overdueJobNote(USABL_HISTORY_WORKFLOW_PATH));
        expect(result.message).not.toContain(NOT_APPLIED);
      }
    }
  });

  it('says it without a build commit too', async () => {
    const result = await installCi(memoryFs({ ...WITHOUT_POLICY, [USABL_HISTORY_WORKFLOW_PATH]: KEPT_HISTORY }), DIRTY, NO_GIT);

    expect(result.message).toContain(
      `The overdue-debt job in ${USABL_HISTORY_WORKFLOW_PATH} ${OVERDUE_JOB_FAILS} ` +
        `If the pin in ${USABL_HISTORY_WORKFLOW_PATH} is older, move it to a usabl-dev/usabl commit from this version or later.`,
    );
  });
});

describe('install names the build commit only for the files that hold it', () => {
  const builtFrom = `pinned to usabl-dev/usabl commit ${SHA}, the commit this usabl 0.3.0 was built from.`;
  const unfetched = 'If that commit cannot be fetched from usabl-dev/usabl, the usabl-engine job fails';
  // A gate edited by hand, which install refuses, holding another pin.
  const EDITED_GATE = pinEngineRef(gateWorkflowFor('main'), OTHER_SHA).replace('name: usabl-gate', 'name: usabl-gate-edited');

  it('names only the history workflow when install refuses the gate', async () => {
    const fs = memoryFs({ ...WITHOUT_POLICY, [USABL_GATE_WORKFLOW_PATH]: EDITED_GATE });

    const result = await installCi(fs, FILLED, NO_GIT);

    expect(result.exitCode).toBe(2);
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(EDITED_GATE);
    expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(pinEngineRef(historyWorkflow('main'), SHA));
    expect(result.message).toContain(`Refusing to overwrite ${USABL_GATE_WORKFLOW_PATH}`);
    expect(result.message).toContain(`The engine in ${USABL_HISTORY_WORKFLOW_PATH} is ${builtFrom} ${unfetched} and the history scan does not run.`);
    expect(result.message).not.toContain(BUILD_PIN_NOTE);
    expect(result.message).not.toContain(`${unfetched} and the gate blocks.`);
  });

  it('says the gate blocks only when a file it names is a gate', async () => {
    // The gate kept another pin, so only the history workflow holds the build commit.
    const historyOnly = await installCi(memoryFs({ ...WITHOUT_POLICY, [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(PREVIOUS_GATE, OTHER_SHA) }), FILLED, NO_GIT);
    // The history workflow is refused, so only the gate holds the build commit.
    const edited = pinEngineRef(historyWorkflow('main'), OTHER_SHA).replace('name: usabl-history', 'name: usabl-history-edited');
    const gateOnly = await installCi(memoryFs({ ...WITHOUT_POLICY, [USABL_HISTORY_WORKFLOW_PATH]: edited }), FILLED, NO_GIT);

    expect(historyOnly.message).toContain(`The engine in ${USABL_HISTORY_WORKFLOW_PATH} is ${builtFrom} ${unfetched} and the history scan does not run.`);
    expect(historyOnly.message).not.toContain(`${unfetched} and the gate blocks.`);
    expect(gateOnly.exitCode).toBe(2);
    expect(gateOnly.message).toContain(`The engine in ${USABL_GATE_WORKFLOW_PATH} is ${builtFrom} ${unfetched} and the gate blocks.`);
    expect(gateOnly.message).not.toContain(BUILD_PIN_NOTE);
  });

  it('keeps the short form when every file holds the build commit', async () => {
    const result = await installCi(memoryFs(WITHOUT_POLICY), FILLED, NO_GIT);

    expect(result.message).toContain(`${BUILD_PIN_NOTE} ${unfetched} and the gate blocks.`);
  });
});

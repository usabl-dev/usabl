/**
 * The history workflow reports overdue accessibility debt on the default branch as its own check:
 * the overdue-debt job runs `usabl debt overdue` with the checked engine, reads only, and runs no
 * application code. The draft before this job, and every earlier draft usabl wrote, is still usabl's
 * own text: doctor reads it as wired, and install rewrites it and keeps its engine pin.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import { earlierForm, pinEngineRef, PREVIOUS_DOWNLOAD_TEXT, TIMEOUT_TEXT } from '../../src/install/ci.js';
import {
  classifyHistoryWorkflow,
  EARLIER_WRITER,
  historyWorkflow,
  installCi,
  LATEST_HISTORY_TEXT,
  OVERDUE_DEBT_JOB,
  USABL_HISTORY_WORKFLOW_PATH,
} from '../../src/install/history-ci.js';
import { NO_GIT } from '../../src/install/repo-git.js';
import type { EnginePin } from '../../src/install/build-info.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const FILLED: EnginePin = { kind: 'filled', sha: SHA, version: '0.3.0' };

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function memoryFs(files: Record<string, string>): InstallFs & { store: Record<string, string> } {
  const store = { ...files };
  return {
    store,
    readFile: async (path) => store[path] ?? null,
    glob: async (patterns) => Object.keys(store).filter((f) => patterns.some((p) => matchGlob(p, f))),
    writeFile: async (path, contents) => {
      store[path] = contents;
    },
  };
}

const APP = {
  'usabl.config.json': JSON.stringify({ appBaseUrl: 'http://127.0.0.1:5173' }),
  'package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
};

function job(draft: string): string {
  const start = draft.indexOf('\n  overdue-debt:\n');
  return start === -1 ? '' : draft.slice(start);
}

describe('the overdue-debt job', () => {
  it('runs usabl debt overdue with the checked engine, after the append, on the default branch only', () => {
    const text = job(historyWorkflow('trunk'));

    expect(text).not.toBe('');
    expect(text).toContain('needs: [usabl-engine, history-scan, history-append]');
    expect(text).toContain("needs.history-scan.result != 'skipped'");
    expect(text).toContain('dist/cli.js" debt overdue');
    expect(text).toContain('persist-credentials: false');
    expect(text).not.toContain('contents: write');
    // No application code: no install and no script of the application.
    expect(text).not.toContain('npm ci');
    expect(text).not.toContain('npm run');
    expect(text).not.toContain('uses: actions/download-artifact');
  });

  it('does not say the history branch is missing when the fetch fails', () => {
    // In a private repository the fetch fails, because the checkout keeps no credentials. The full
    // checkout already fetched every branch, so the report reads that copy, and the line says so.
    const text = job(historyWorkflow('main'));

    expect(text).not.toContain('no usabl/history branch yet');
    expect(text).toContain(
      '|| echo "git fetch of usabl/history failed; the report reads the copy the full checkout fetched, if there is one"',
    );
  });

  it('tells the installer every way the job fails, that it runs after a failed append, and not to require it', async () => {
    const result = await installCi(memoryFs(APP), FILLED, NO_GIT);

    expect(result.message).toContain('It also runs when the scan or the append failed.');
    expect(result.message).toContain('exits 4');
    expect(result.message).toContain('Do not make overdue-debt a required check');
  });

  it('adds no permission: the workflow still has one job that may write', () => {
    expect(historyWorkflow('main').split('contents: write')).toHaveLength(2);
    expect(OVERDUE_DEBT_JOB.split('\n').filter((line) => line.trim().startsWith('contents:'))).toEqual(['      contents: read']);
  });

  it('is the only change from the draft before it, for any branch and either submodule form', () => {
    for (const [branch, submodules] of [['main', false], ['trunk', true]] as const) {
      const draft = earlierForm(historyWorkflow(branch, submodules), EARLIER_WRITER);
      expect(draft.split(OVERDUE_DEBT_JOB)).toHaveLength(2);
      expect(earlierForm(draft, LATEST_HISTORY_TEXT)).toBe(draft.replace(OVERDUE_DEBT_JOB, ''));
      expect(job(draft)).toBe(OVERDUE_DEBT_JOB);
    }
  });

  it('upgrades the exact previous history writer and keeps the pin on either checkout form', async () => {
    for (const submodules of [false, true]) {
      const current = historyWorkflow('trunk', submodules);
      const previous = earlierForm(current, EARLIER_WRITER);
      expect(sha256(previous)).toBe(submodules
        ? '4fe2eae6cdddce23d11ab70e5b0e05734a6810aeac111d772b97b6c44289301a'
        : '1ea837f9298b6309c9fdbe3fa84a379c64f5a913bd75629c042898fe5307c0f9');
      const before = pinEngineRef(previous, SHA);
      expect(classifyHistoryWorkflow(before)).toBe('wired');
      const fs = memoryFs({ ...APP, ...(submodules ? { '.gitmodules': '[submodule "x"]\n\tpath = x\n\turl = ../x.git\n' } : {}), [USABL_HISTORY_WORKFLOW_PATH]: before });
      const result = await installCi(fs, FILLED, NO_GIT);
      expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(pinEngineRef(current, SHA));
      expect(result.message).toContain('removes checkout credentials');
      expect(result.message).not.toContain('This draft adds the overdue-debt job');
      expect(classifyHistoryWorkflow(before.replace('if git push', 'if history_git push'))).toBe('drifted');
    }
  });

  it('pins the bytes of the draft before this job, which earlier installs wrote', () => {
    // The digests the previous build recorded for its history drafts with the earlier download
    // script, so this change cannot move the text usabl recognises. That draft also had no time
    // limits, which are taken out after the job.
    const before = (branch: string, submodules: boolean): string =>
      earlierForm(earlierForm(earlierForm(historyWorkflow(branch, submodules), LATEST_HISTORY_TEXT), TIMEOUT_TEXT), PREVIOUS_DOWNLOAD_TEXT);
    expect(sha256(before('trunk', false))).toBe('3d2ddc38df25911ecff221bd929a066825ec6e6b95ab52e679b706b684b075a9');
    expect(sha256(before('trunk', true))).toBe('2bcf3110e3f0ac9ad9345d71f493ef26816ffaae790bf8f44e99b32a262c379c');
  });

  it('reads the draft before this job as wired, and install rewrites it and keeps the pin', async () => {
    for (const submodules of [false, true]) {
      const current = historyWorkflow('trunk', submodules);
      const before = pinEngineRef(earlierForm(current, LATEST_HISTORY_TEXT), SHA);
      expect(classifyHistoryWorkflow(before)).toBe('wired');
      const fs = memoryFs({ ...APP, ...(submodules ? { '.gitmodules': '[submodule "x"]\n\tpath = x\n\turl = ../x.git\n' } : {}), [USABL_HISTORY_WORKFLOW_PATH]: before });
      const result = await installCi(fs, FILLED, NO_GIT);
      expect(fs.store[USABL_HISTORY_WORKFLOW_PATH]).toBe(pinEngineRef(current, SHA));
      expect(result.message).toContain('This draft adds the overdue-debt job');
      expect(result.message).toContain(`The engine pin ${SHA} is kept.`);
    }
  });

  it('still recognises each older draft, with or without the earlier download script', () => {
    const current = historyWorkflow('trunk');
    const before = earlierForm(current, LATEST_HISTORY_TEXT);
    const beforeLimits = earlierForm(before, TIMEOUT_TEXT);
    expect(beforeLimits).not.toBe(before);
    expect(classifyHistoryWorkflow(pinEngineRef(beforeLimits, SHA))).toBe('wired');
    expect(classifyHistoryWorkflow(pinEngineRef(earlierForm(beforeLimits, PREVIOUS_DOWNLOAD_TEXT), SHA))).toBe('wired');
    // A file that kept the job but took back only part of it is someone's edit, not usabl's draft.
    expect(classifyHistoryWorkflow(pinEngineRef(current.replace('debt overdue', 'debt'), SHA))).toBe('drifted');
  });
});

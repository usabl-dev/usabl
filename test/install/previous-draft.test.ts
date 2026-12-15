/**
 * The gate and the docs gate the build before the verdict hint change wrote. Their Enforce
 * accessibility step said to see the usabl comment for the accessibility barriers on every result
 * that is not a pass, and their verdict step published no enforce exit code. That file decides the
 * same verdict as this draft, so `usabl doctor` still reads it as usabl's own draft: wired when
 * pinned, and drifted only for the reasons it was before (the placeholder, or a missing submodule
 * setting). `usabl install --ci` and `--docs-ci` rewrite it to this draft, keep its pin and its
 * branch, and say why. A file that is that draft with any edit is still refused.
 */
import { createHash } from 'node:crypto';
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
  LATEST_GATE_CHANGE,
  LATEST_GATE_TEXT,
  pinEngineRef,
  PREVIOUS_GATE_TEXT,
  TIMEOUT_TEXT,
  USABL_DOCS_GATE_WORKFLOW_PATH,
  USABL_GATE_WORKFLOW_PATH,
} from '../../src/install/ci.js';
import { classifyHistoryWorkflow, historyWorkflow, installCi, LATEST_HISTORY_TEXT, USABL_HISTORY_WORKFLOW_PATH } from '../../src/install/history-ci.js';
import { installDocsCi } from '../../src/install/docs-ci.js';
import { NO_GIT } from '../../src/install/repo-git.js';
import { collectDoctorReport, type SurfaceReport } from '../../src/doctor/index.js';
import { fakeGit } from './fake-git.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const FILLED: EnginePin = { kind: 'filled', sha: SHA, version: '0.3.0' };
const DIRTY: EnginePin = { kind: 'placeholder', reason: 'this usabl was built outside git' };
const CONFIG = JSON.stringify({ appBaseUrl: 'http://127.0.0.1:9000' });
const APP = { 'usabl.config.json': CONFIG, 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }) };
const GITMODULES = '[submodule "lib"]\n\tpath = lib\n\turl = https://github.com/example/lib.git\n';

// No earlier draft set a time limit or fetched the base commit with its full history, so each is
// built from this draft with the full fetch put back first and then the limits taken out.
const beforeLimits = (draft: string): string => earlierForm(earlierForm(draft, LATEST_GATE_TEXT), TIMEOUT_TEXT);
const previousGate = (branch: string, submodules = false): string =>
  earlierForm(beforeLimits(gateWorkflowFor(branch, submodules)), PREVIOUS_GATE_TEXT);
const previousDocsGate = (branch: string, submodules = false): string =>
  earlierForm(beforeLimits(docsGateWorkflowFor(branch, submodules)), PREVIOUS_GATE_TEXT);

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

// sha256 of each gate draft as the build before the verdict hint change wrote it, with the
// placeholder pin. The previous form usabl recognises must be exactly these bytes.
const BEFORE_HINT_DIGESTS: Record<string, string> = {
  'gate main': '7fcd768b21ecb5a5bd0dc56a5d59685a5bec9b53cb9f89557d41a98621fe74d0',
  'docs main': '9a402514dedab40de015bdfd1df9c724c4333d60d45425ef86731c77965091ad',
  'gate trunk': '265fc90826e39d9deda851069e1146965b984ef1893911d90932eba5f87ef2d2',
  'docs trunk': 'd8ea063fd8d91b607d0238a8462091bce5c4bfbd7b3d998da7056ab34bb8ef12',
  'gate main submodules': '995a44a13ef5356ee3a173baece0bb837250f8ef4c7f4204b4dc61131aef1901',
  'docs main submodules': 'dfa27e34f9182c59b37440d5abaef3f856dcfc56de2ae4d5547f093f749198ec',
  'gate trunk submodules': '978f83207d4a16c785f837f73426558f12598fa2129ef456363443c4f4aebf85',
  'docs trunk submodules': '6cbcdd5c79aca5c11ba87791cdfbcb25c569968dee47f8b97fd458e5af7876c5',
};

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

async function doctor(files: Record<string, string>, id: 'ci' | 'docs-ci'): Promise<SurfaceReport> {
  const reports = await collectDoctorReport({
    fs: {
      readFile: async (path) => files[path] ?? null,
      glob: async (patterns) => Object.keys(files).filter((f) => patterns.some((p) => matchGlob(p, f))),
      writeFile: async () => {
        throw new Error('doctor must never write');
      },
    },
    readWorkflow: async (path) => files[path] ?? null,
    gh: { getJson: async () => null },
    configPath: 'usabl.config.json',
    env: {},
    probePlaywrightChromium: async () => 'wired',
    probeChromiumSandbox: async () => 'available',
  });
  const found = reports.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`no ${id} report`);
  return found;
}

const REWROTE = (path: string): string =>
  `Rewrote ${path}. It held the unedited draft an earlier 0.3.0 build wrote, whose Enforce accessibility step said to look for accessibility barriers on every result that is not a pass. This draft names what holds the merge. This draft also sets a time limit on every job, which a repository variable can change, so a run that hangs no longer holds its runner for hours.${LATEST_GATE_CHANGE}`;
const REVIEW = 'Review the file and commit it: the change is only on disk until you do.';

describe('the previous form usabl recognises', () => {
  it('is byte for byte the draft the build before the verdict hint change wrote', () => {
    for (const branch of ['main', 'trunk']) {
      for (const submodules of [false, true]) {
        const suffix = `${branch}${submodules ? ' submodules' : ''}`;
        expect(sha256(previousGate(branch, submodules)), `gate ${suffix}`).toBe(BEFORE_HINT_DIGESTS[`gate ${suffix}`]);
        expect(sha256(previousDocsGate(branch, submodules)), `docs ${suffix}`).toBe(BEFORE_HINT_DIGESTS[`docs ${suffix}`]);
      }
    }
  });

  it('restores each earlier verdict step and every copy of the download script', () => {
    for (const [now, before] of PREVIOUS_GATE_TEXT) {
      // Three jobs include the download script. The other steps each appear once.
      for (const draft of [gateWorkflowFor('main'), gateWorkflowFor('trunk', true), docsGateWorkflowFor('main'), docsGateWorkflowFor('trunk', true)]) {
        expect(draft.split(now)).toHaveLength(now === 'await out.writeFile(chunk);' ? 4 : 2);
        expect(earlierForm(draft, PREVIOUS_GATE_TEXT)).not.toContain(now);
        expect(earlierForm(draft, PREVIOUS_GATE_TEXT)).toContain(before);
      }
    }
    expect(previousGate('main')).toContain('see the usabl comment for the accessibility barriers"\n');
    expect(previousGate('main')).not.toContain('enforce_exit');
  });
});

describe('doctor and the previous form', () => {
  const workflows = [
    { path: USABL_GATE_WORKFLOW_PATH, draft: gateWorkflowFor, classify: classifyGateWorkflow, install: installCi,
      digests: ['ee5d6b0f05f55268dfe6d96a75ec3f2fd9e618a39697a9eadb4faf34f8558cef', 'd380e64052f1c6851a8ae8de0f65936104aab94021111308fcf306e9f34992ad'] },
    { path: USABL_DOCS_GATE_WORKFLOW_PATH, draft: docsGateWorkflowFor, classify: classifyDocsGateWorkflow, install: installDocsCi,
      digests: ['8132d1cf69e1d936da50460e7f1974d6c145a625946552549539aef3d93d8905', 'e2ef167c143b74b08ee027383a2a3f009afac08a3c06ebad620c60216c5a8c8a'] },
    { path: USABL_HISTORY_WORKFLOW_PATH, draft: historyWorkflow, classify: classifyHistoryWorkflow, install: installCi,
      digests: ['3d2ddc38df25911ecff221bd929a066825ec6e6b95ab52e679b706b684b075a9', '2bcf3110e3f0ac9ad9345d71f493ef26816ffaae790bf8f44e99b32a262c379c'],
      // The history draft gained the overdue-debt job after the download fix, so the draft with the
      // earlier download script also had no such job.
      latest: LATEST_HISTORY_TEXT },
  ];

  it.each(workflows)('upgrades the exact earlier download script in $path and preserves the pin', async workflow => {
    for (const submodules of [false, true]) {
      const current = workflow.draft('trunk', submodules);
      // The overdue-debt job is taken out before the limits, the same order install uses.
      const before = 'latest' in workflow ? earlierForm(current, workflow.latest) : current;
      const earlier = beforeLimits(before).replaceAll('await out.writeFile(chunk);', 'await out.write(chunk);');
      expect(sha256(earlier)).toBe(workflow.digests[Number(submodules)]);
      expect(workflow.classify(earlier)).toBe('unpinned');
      const pinned = pinEngineRef(earlier, OTHER_SHA);
      expect(workflow.classify(pinned)).toBe('wired');
      const fs = memoryFs({ ...APP, ...(submodules ? { '.gitmodules': GITMODULES } : {}), [workflow.path]: pinned });
      const result = await workflow.install(fs, FILLED, NO_GIT);
      expect(result.message).toContain('This draft writes each complete download chunk to disk.');
      expect(fs.store[workflow.path]).toBe(pinEngineRef(current, OTHER_SHA));
      const partial = pinned.replace('await out.write(chunk);', 'await out.writeFile(chunk);');
      expect(workflow.classify(partial)).toBe('drifted');
      const edited = memoryFs({ ...APP, [workflow.path]: partial });
      await workflow.install(edited, FILLED, NO_GIT);
      expect(edited.store[workflow.path]).toBe(partial);
    }
  });

  it('reads it pinned as wired, for the app gate and the docs gate, on any branch', async () => {
    expect(classifyGateWorkflow(pinEngineRef(previousGate('trunk'), SHA))).toBe('wired');
    expect(classifyGateWorkflow(pinEngineRef(previousGate('main', true), SHA))).toBe('wired');
    expect(classifyDocsGateWorkflow(pinEngineRef(previousDocsGate('trunk'), SHA))).toBe('wired');
    expect((await doctor({ [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(previousGate('trunk'), SHA) }, 'ci')).state).toBe('wired');
    expect((await doctor({ [USABL_DOCS_GATE_WORKFLOW_PATH]: pinEngineRef(previousDocsGate('main'), SHA) }, 'docs-ci')).state).toBe('wired');
  });

  it('reads it with the placeholder as drifted with the pin step, as before', async () => {
    const found = await doctor({ [USABL_GATE_WORKFLOW_PATH]: previousGate('main') }, 'ci');
    expect(found.state).toBe('drifted');
    expect(found.nextStep).toContain('the engine ref is still the placeholder');
  });

  it('reads it without the submodule setting as drifted in a repository with submodules, as before', async () => {
    const found = await doctor({ '.gitmodules': GITMODULES, [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(previousGate('main'), SHA) }, 'ci');
    expect(found.state).toBe('drifted');
    expect(found.nextStep).toContain('.gitmodules');
    expect(found.nextStep).toContain('usabl install --ci');
  });

  it('reads it with any edit as drifted', () => {
    const pinned = pinEngineRef(previousGate('main'), SHA);
    for (const edited of [
      pinned.replace('see the usabl comment for the accessibility barriers', 'see the usabl comment'),
      pinned.replace('            exit 1\n', '            exit 0\n'),
      `${pinned}\n`,
    ]) {
      expect(classifyGateWorkflow(edited)).toBe('drifted');
    }
  });
});

describe('install and the previous form', () => {
  it('rewrites the gate to this draft, keeps its pin and its branch, and says why', async () => {
    const fs = memoryFs({ ...APP, [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(previousGate('trunk'), OTHER_SHA) });
    const result = await installCi(fs, FILLED, fakeGit('main', { 'usabl.config.json': CONFIG }));
    expect(result.exitCode).toBe(0);
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('trunk'), OTHER_SHA));
    expect(result.message).toContain(`${REWROTE(USABL_GATE_WORKFLOW_PATH)} The engine pin ${OTHER_SHA} is kept. ${REVIEW}`);
  });

  it('fills the pin in the previous placeholder draft, or keeps the placeholder without a commit', async () => {
    const filled = memoryFs({ ...APP, [USABL_GATE_WORKFLOW_PATH]: previousGate('main') });
    const result = await installCi(filled, FILLED, NO_GIT);
    expect(filled.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('main'), SHA));
    expect(result.message).toContain(`${REWROTE(USABL_GATE_WORKFLOW_PATH)} ${REVIEW}`);

    const dirty = memoryFs({ ...APP, [USABL_GATE_WORKFLOW_PATH]: previousGate('main') });
    await installCi(dirty, DIRTY, NO_GIT);
    expect(dirty.store[USABL_GATE_WORKFLOW_PATH]).toBe(gateWorkflowFor('main'));
  });

  it('rewrites the previous form without submodules to the form with them when .gitmodules is there', async () => {
    const fs = memoryFs({ ...APP, '.gitmodules': GITMODULES, [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(previousGate('main'), OTHER_SHA) });
    const result = await installCi(fs, FILLED, fakeGit('main'));
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('main', true), OTHER_SHA));
    expect(result.message).toContain(
      `${REWROTE(USABL_GATE_WORKFLOW_PATH)} This repository has a .gitmodules file, so the checkout steps usabl reads or builds from now set up submodules. The engine pin ${OTHER_SHA} is kept. ${REVIEW}`,
    );
  });

  it('rewrites the previous form with submodules to the form without them when .gitmodules is gone', async () => {
    const fs = memoryFs({ ...APP, [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(previousGate('main', true), OTHER_SHA) });
    const result = await installCi(fs, FILLED, fakeGit('main'));
    expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(gateWorkflowFor('main'), OTHER_SHA));
    expect(result.message).toContain(
      `${REWROTE(USABL_GATE_WORKFLOW_PATH)} This repository has no .gitmodules file, so it is now the draft that sets up no submodule. The engine pin ${OTHER_SHA} is kept. ${REVIEW}`,
    );
  });

  it('rewrites the previous docs gate', async () => {
    const fs = memoryFs({ [USABL_DOCS_GATE_WORKFLOW_PATH]: pinEngineRef(previousDocsGate('trunk'), OTHER_SHA) });
    const result = await installDocsCi(fs, FILLED, fakeGit('main'));
    expect(fs.store[USABL_DOCS_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(docsGateWorkflowFor('trunk'), OTHER_SHA));
    expect(result.message).toContain(`${REWROTE(USABL_DOCS_GATE_WORKFLOW_PATH)} The engine pin ${OTHER_SHA} is kept. ${REVIEW}`);
  });

  it('still refuses the previous form with any edit, and writes nothing over it', async () => {
    const pinned = pinEngineRef(previousGate('main'), OTHER_SHA);
    for (const edited of [
      pinned.replace('runs-on: ubuntu-latest', 'runs-on: self-hosted'),
      pinned.replace('see the usabl comment for the accessibility barriers', 'see the usabl comment'),
      `${pinned}\n`,
    ]) {
      const fs = memoryFs({ ...APP, [USABL_GATE_WORKFLOW_PATH]: edited });
      const result = await installCi(fs, FILLED, fakeGit('main'));
      expect(result.exitCode).toBe(2);
      expect(fs.store[USABL_GATE_WORKFLOW_PATH]).toBe(edited);
    }
  });
});

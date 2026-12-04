/**
 * A repository that has a .gitmodules file needs the submodule setting on the checkouts the gate
 * and the history workflow read and build from. A workflow that is usabl's draft without it reads
 * every submodule change a glob reaches as NOT COVERED, so doctor never reads it as wired there: it
 * says why and names the install command that rewrites it, keeping the pin. The draft with the
 * setting is wired, and so is the draft without it in a repository with no .gitmodules file.
 */
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import {
  docsGateWorkflowFor,
  gateWorkflowFor,
  pinEngineRef,
  USABL_DOCS_GATE_WORKFLOW_PATH,
  USABL_GATE_WORKFLOW_PATH,
} from '../../src/install/ci.js';
import { historyWorkflow, USABL_HISTORY_WORKFLOW_PATH } from '../../src/install/history-ci.js';
import { collectDoctorReport, type SurfaceReport } from '../../src/doctor/index.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const GITMODULES = '[submodule "lib"]\n\tpath = lib\n\turl = https://github.com/example/lib.git\n';

function readOnlyFs(files: Record<string, string>): InstallFs {
  return {
    readFile: async (path) => files[path] ?? null,
    glob: async (patterns) => Object.keys(files).filter((f) => patterns.some((p) => matchGlob(p, f))),
    writeFile: async () => {
      throw new Error('doctor must never write');
    },
  };
}

async function report(files: Record<string, string>, id: string): Promise<SurfaceReport> {
  const reports = await collectDoctorReport({
    fs: readOnlyFs(files),
    readWorkflow: (path) => readOnlyFs(files).readFile(path),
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

const CASES = [
  { id: 'ci', path: USABL_GATE_WORKFLOW_PATH, draft: gateWorkflowFor, command: 'usabl install --ci' },
  { id: 'history-ci', path: USABL_HISTORY_WORKFLOW_PATH, draft: historyWorkflow, command: 'usabl install --ci' },
  { id: 'docs-ci', path: USABL_DOCS_GATE_WORKFLOW_PATH, draft: docsGateWorkflowFor, command: 'usabl install --docs-ci' },
] as const;

describe('usabl doctor in a repository with a .gitmodules file', () => {
  for (const { id, path, draft, command } of CASES) {
    it(`reads the ${id} draft without the submodule setting as drifted, and names ${command}`, async () => {
      const found = await report({ '.gitmodules': GITMODULES, [path]: pinEngineRef(draft('trunk', false), SHA) }, id);
      expect(found.state).toBe('drifted');
      expect(found.nextStep).toContain('.gitmodules');
      expect(found.nextStep).toContain('submodules: recursive');
      expect(found.nextStep).toContain(`"${command}"`);
      expect(found.nextStep).toContain('keeps its engine pin');
    });

    it(`reads the ${id} draft with the submodule setting as wired`, async () => {
      const found = await report({ '.gitmodules': GITMODULES, [path]: pinEngineRef(draft('trunk', true), SHA) }, id);
      expect(found).toMatchObject({ state: 'wired', nextStep: '' });
    });

    it(`reads the ${id} draft without the setting as wired when there is no .gitmodules file`, async () => {
      const found = await report({ [path]: pinEngineRef(draft('trunk', false), SHA) }, id);
      expect(found).toMatchObject({ state: 'wired', nextStep: '' });
    });
  }

  it('still names the placeholder edit for a draft without the setting that has no pin', async () => {
    const found = await report({ '.gitmodules': GITMODULES, [USABL_GATE_WORKFLOW_PATH]: gateWorkflowFor('trunk', false) }, 'ci');
    expect(found.state).toBe('drifted');
    expect(found.nextStep).toContain('"usabl install --ci"');
    expect(found.nextStep).toContain('PIN_TO_A_TRUSTED_USABL_COMMIT');
  });
});

/**
 * GitHub runs every workflow file in .github/workflows/, and branch protection matches the required
 * check by name. So an old gate left there under another name, after an upgrade, runs on each pull
 * request, and its usabl-required job can stand in for the new one. Doctor warns when more than one
 * workflow file defines a job named usabl-required, names each file, and says to remove the old one.
 * With one such file, the report is the one it was before.
 */
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import {
  docsGateWorkflowFor,
  pinEngineRef,
  USABL_DOCS_GATE_WORKFLOW,
  USABL_DOCS_GATE_WORKFLOW_PATH,
  USABL_GATE_WORKFLOW,
  USABL_GATE_WORKFLOW_PATH,
} from '../../src/install/ci.js';
import { collectDoctorReport, formatDoctorReport, type SurfaceReport } from '../../src/doctor/index.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const CONFIG = JSON.stringify({
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
});
const GATE = pinEngineRef(USABL_GATE_WORKFLOW, SHA);
const OLD_GATE_PATH = '.github/workflows/usabl-gate-0.2.yml';
// The shape of a 0.2.x gate: a workflow named usabl-gate whose aggregate job is usabl-required.
const OLD_GATE = [
  'name: usabl-gate',
  'on:',
  '  pull_request:',
  '    branches: [main]',
  'jobs:',
  '  usabl-scan:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo scan',
  '  usabl-required:',
  '    needs: [usabl-scan]',
  '    if: always()',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo decide',
  '',
].join('\n');
// The shape of a 0.2.0 gate: its required job was usabl-policy, and it had no usabl-required job.
const GATE_0_2_0 = [
  'name: usabl-gate',
  'on:',
  '  pull_request:',
  '    branches: [main]',
  'jobs:',
  '  gate-comment:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo scan',
  '  usabl-policy:',
  '    needs: gate-comment',
  '    if: always()',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo decide',
  '',
].join('\n');
// The shape of a 0.2.2 docs gate, which this version does not read as its own docs gate.
const OLD_DOCS_GATE = OLD_GATE.replace('name: usabl-gate', 'name: usabl-docs-gate');
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const OTHER_WORKFLOW = [
  'name: build',
  'on: [pull_request]',
  'jobs:',
  '  build:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo usabl-required is the check the gate sets',
  '',
].join('\n');

function readOnlyFs(files: Record<string, string>, unreadable: readonly string[] = []): InstallFs {
  return {
    readFile: async (path) => {
      if (unreadable.includes(path)) throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES' });
      return files[path] ?? null;
    },
    glob: async (patterns) => [...Object.keys(files), ...unreadable].filter((f) => patterns.some((p) => matchGlob(p, f))),
    writeFile: async () => {
      throw new Error('doctor must never write');
    },
  };
}

async function reports(workflows: Record<string, string>, unreadable: readonly string[] = []): Promise<SurfaceReport[]> {
  const fs = readOnlyFs({ 'usabl.config.json': CONFIG, ...workflows }, unreadable);
  return collectDoctorReport({
    fs,
    readWorkflow: (path) => fs.readFile(path),
    gh: { getJson: async () => null },
    configPath: 'usabl.config.json',
    env: {},
    probePlaywrightChromium: async () => 'wired',
    probeChromiumSandbox: async () => 'available',
  });
}

const requiredJob = (list: SurfaceReport[]): SurfaceReport | undefined => list.find((report) => report.id === 'required-job');

describe('doctor and a second workflow that defines usabl-required', () => {
  it('warns when two workflow files define the job, names each file, and says to remove the old one', async () => {
    const list = await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, [OLD_GATE_PATH]: OLD_GATE });
    const report = requiredJob(list);

    expect(report?.state).toBe('drifted');
    expect(report?.label).toBe('required check (one usabl-required job in .github/workflows/)');
    expect(report?.nextStep).toBe(
      `More than one workflow file defines a job named usabl-required: ${OLD_GATE_PATH}, ${USABL_GATE_WORKFLOW_PATH}. ` +
        'GitHub runs every workflow file in .github/workflows/, and branch protection matches the required check by name, so the usabl-required job in one file can stand in for the one in another. ' +
        'If one of them is an old gate, remove it: delete it, or move it out of .github/workflows/ (git keeps the old version).',
    );
    expect(formatDoctorReport(list)).toContain('[drifted] required check (one usabl-required job in .github/workflows/)');
  });

  it('says nothing when one workflow file defines the job', async () => {
    const one = await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE });
    const none = await reports({});

    expect(requiredJob(one)).toBeUndefined();
    expect(requiredJob(none)).toBeUndefined();
    // The gate's own report is unchanged by the new check.
    expect(one.find((report) => report.id === 'ci')?.state).toBe('wired');
  });

  it('says nothing when the other workflow file has a job with a different name', async () => {
    // The other file names usabl-required only in a step's text, which defines no job.
    const list = await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, '.github/workflows/build.yml': OTHER_WORKFLOW });

    expect(requiredJob(list)).toBeUndefined();
    expect(formatDoctorReport(list)).toBe(formatDoctorReport(await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE })));
  });

  it('counts a .yaml file, and a job whose name is usabl-required under another key', async () => {
    const renamed = OLD_GATE.replace('  usabl-required:\n', '  decide:\n    name: usabl-required\n');
    const list = await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, '.github/workflows/old-gate.yaml': renamed });

    expect(requiredJob(list)?.state).toBe('drifted');
    expect(requiredJob(list)?.nextStep).toContain('.github/workflows/old-gate.yaml, .github/workflows/usabl-gate.yml.');
  });

  it('reads the app gate and the docs gate usabl writes as one gate each, and counts an old gate beside either', async () => {
    // A repository may run both gates. Each names its required job usabl-required, so that pair
    // alone is not a second gate.
    const docsGate = pinEngineRef(USABL_DOCS_GATE_WORKFLOW, SHA);
    expect(requiredJob(await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, [USABL_DOCS_GATE_WORKFLOW_PATH]: docsGate }))).toBeUndefined();

    const oldDocs = '.github/workflows/usabl-docs-gate-0.2.yml';
    const besideDocs = requiredJob(await reports({ [USABL_DOCS_GATE_WORKFLOW_PATH]: docsGate, [oldDocs]: OLD_GATE }));
    expect(besideDocs?.state).toBe('drifted');
    expect(besideDocs?.nextStep).toContain(`${oldDocs}, ${USABL_DOCS_GATE_WORKFLOW_PATH}.`);

    const besideBoth = requiredJob(await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, [USABL_DOCS_GATE_WORKFLOW_PATH]: docsGate, [OLD_GATE_PATH]: OLD_GATE }));
    expect(besideBoth?.nextStep).toContain(`${USABL_DOCS_GATE_WORKFLOW_PATH}, ${OLD_GATE_PATH}, ${USABL_GATE_WORKFLOW_PATH}.`);
  });

  it('counts a file YAML cannot read when its text names the job, so a reading usabl cannot make hides nothing', async () => {
    const broken = `${OLD_GATE}  usabl-required:\n    runs-on: ubuntu-latest\n`;
    const list = await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, [OLD_GATE_PATH]: broken });

    expect(requiredJob(list)?.state).toBe('drifted');
  });

  it('is unknown when a workflow file it cannot read could be the second one', async () => {
    const list = await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE }, [OLD_GATE_PATH]);
    const report = requiredJob(list);

    expect(report?.state).toBe('unknown');
    expect(report?.nextStep).toBe(
      `usabl could not read ${OLD_GATE_PATH}, so it cannot confirm that only one workflow file defines a job named usabl-required. ` +
        'Check by hand that no old gate is left in .github/workflows/.',
    );
    // With no other workflow file, an unreadable one cannot be a second gate.
    expect(requiredJob(await reports({}, [OLD_GATE_PATH]))).toBeUndefined();
  });
});

describe('doctor and a 0.2.0 gate left beside the gate', () => {
  it('counts a 0.2.0 gate under another name, whose required job was usabl-policy', async () => {
    const old = '.github/workflows/old.yaml';
    const list = await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, [old]: GATE_0_2_0 });
    const report = requiredJob(list);

    expect(report?.state).toBe('drifted');
    expect(report?.nextStep).toBe(
      `More than one workflow file defines a usabl gate's required job: ${old}, ${USABL_GATE_WORKFLOW_PATH}. ` +
        `${old} has a usabl-policy job and no usabl-required job, as a usabl 0.2.0 gate does, whose required check was usabl-policy. ` +
        'GitHub runs every workflow file in .github/workflows/, so an old gate there still runs on each pull request, and branch protection matches a required check by name, so a job in one file can stand in for the job of the same name in another. ' +
        'If one of them is an old gate, remove it: delete it, or move it out of .github/workflows/ (git keeps the old version).',
    );
    expect(formatDoctorReport(list)).toContain('[drifted] required check (one usabl-required job in .github/workflows/)');
  });

  it('counts it when YAML cannot read it and its text names the job', async () => {
    const broken = `${GATE_0_2_0}  usabl-policy:\n    runs-on: ubuntu-latest\n`;

    expect(requiredJob(await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, [OLD_GATE_PATH]: broken }))?.state).toBe('drifted');
  });

  it('says nothing for a 0.2.0 gate alone, at the gate path or under another name', async () => {
    expect(requiredJob(await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE_0_2_0 }))).toBeUndefined();
    expect(requiredJob(await reports({ [OLD_GATE_PATH]: GATE_0_2_0 }))).toBeUndefined();
  });
});

describe('doctor and a file at the docs gate path that is not a docs gate', () => {
  // The app gate and the docs gate usabl writes are a pair, not a second gate. A file at the docs
  // gate path is that docs gate only when it is a docs gate draft this version recognises.
  it('counts a 0.2.2 app gate saved at the docs gate path', async () => {
    const report = requiredJob(await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, [USABL_DOCS_GATE_WORKFLOW_PATH]: OLD_GATE }));

    expect(report?.state).toBe('drifted');
    expect(report?.nextStep).toContain(`More than one workflow file defines a job named usabl-required: ${USABL_DOCS_GATE_WORKFLOW_PATH}, ${USABL_GATE_WORKFLOW_PATH}.`);
  });

  it('counts a 0.2.2 docs gate kept at the docs gate path beside the new app gate', async () => {
    const report = requiredJob(await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, [USABL_DOCS_GATE_WORKFLOW_PATH]: OLD_DOCS_GATE }));

    expect(report?.state).toBe('drifted');
    expect(report?.nextStep).toContain(`${USABL_DOCS_GATE_WORKFLOW_PATH}, ${USABL_GATE_WORKFLOW_PATH}.`);
  });

  it('counts a copy of the current app gate at the docs gate path', async () => {
    const copy = pinEngineRef(USABL_GATE_WORKFLOW, OTHER_SHA);
    const report = requiredJob(await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, [USABL_DOCS_GATE_WORKFLOW_PATH]: copy }));

    expect(report?.state).toBe('drifted');
    expect(report?.nextStep).toContain(`${USABL_DOCS_GATE_WORKFLOW_PATH}, ${USABL_GATE_WORKFLOW_PATH}.`);
  });

  it('still reads a docs gate this version recognises as the pair, pinned or not, in either submodule form', async () => {
    for (const docsGate of [USABL_DOCS_GATE_WORKFLOW, pinEngineRef(docsGateWorkflowFor('main', true), SHA), pinEngineRef(docsGateWorkflowFor('trunk'), SHA)]) {
      expect(requiredJob(await reports({ [USABL_GATE_WORKFLOW_PATH]: GATE, [USABL_DOCS_GATE_WORKFLOW_PATH]: docsGate }))).toBeUndefined();
    }
  });
});

/**
 * Doctor reports the overdue debt policy only when it is on, so a repository without it sees the
 * report it always saw. With enforce true and no deadline, nothing is overdue, and doctor says so.
 */
import { describe, expect, it } from 'vitest';
import { matchGlob } from '../../src/primitives/match-glob.js';
import type { InstallFs } from '../../src/install/index.js';
import { collectDoctorReport, formatDoctorReport, type SurfaceReport } from '../../src/doctor/index.js';

const BASE = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/App.tsx', wideBlastGlobs: [] },
  surfaces: [],
  guardedPaths: ['usabl.config.json'],
};
const ENTRY = { screenId: 'clusters', layer: 'axe', rule: 'color-contrast', elementKey: 'clusters|color-contrast|name:save', identityBasis: 'name', count: 1 };

function readOnlyFs(files: Record<string, string>): InstallFs {
  return {
    readFile: async (path) => files[path] ?? null,
    glob: async (patterns) => Object.keys(files).filter((f) => patterns.some((p) => matchGlob(p, f))),
    writeFile: async () => {
      throw new Error('doctor must never write');
    },
  };
}

async function reports(config: object, floor?: object): Promise<SurfaceReport[]> {
  const files: Record<string, string> = {
    'usabl.config.json': JSON.stringify(config),
    ...(floor === undefined ? {} : { '.usabl-evidence.json': JSON.stringify(floor) }),
  };
  return collectDoctorReport({
    fs: readOnlyFs(files),
    readWorkflow: (path) => readOnlyFs(files).readFile(path),
    gh: { getJson: async () => null },
    configPath: 'usabl.config.json',
    env: {},
    probePlaywrightChromium: async () => 'wired',
    probeChromiumSandbox: async () => 'available',
  });
}

describe('doctor and the overdue debt policy', () => {
  it('prints the same report as before when the policy is absent or off', async () => {
    const before = formatDoctorReport(await reports(BASE));
    expect(before).not.toContain('overdue debt policy');
    expect(formatDoctorReport(await reports({ ...BASE, debtPolicy: { enforce: false, maxAgeDays: 30 } }))).toBe(before);
  });

  it('says nothing is overdue when the policy is on with no deadline', async () => {
    const report = (await reports({ ...BASE, debtPolicy: { enforce: true } }, { version: 3, entries: [ENTRY] })).find((r) => r.id === 'debt-policy');

    expect(report?.state).toBe('missing');
    expect(report?.nextStep).toContain('it sets no deadline, so nothing is overdue');
  });

  it('reports the policy as wired with maxAgeDays or a due date', async () => {
    const byAge = (await reports({ ...BASE, debtPolicy: { enforce: true, maxAgeDays: 90 } })).find((r) => r.id === 'debt-policy');
    const byDate = (await reports({ ...BASE, debtPolicy: { enforce: true } }, { version: 3, entries: [{ ...ENTRY, due: '2027-03-01T00:00:00.000Z' }] })).find((r) => r.id === 'debt-policy');

    expect(byAge?.state).toBe('wired');
    expect(byAge?.nextStep).toContain('older than 90 days');
    expect(byDate?.state).toBe('wired');
    expect(byDate?.nextStep).toContain('1 entry has one');
  });
});

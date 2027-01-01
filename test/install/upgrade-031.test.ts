import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { collectDoctorReport } from '../../src/doctor/index.js';
import type { InstallFs, InstallResult } from '../../src/install/index.js';
import { planClaude, writeClaude } from '../../src/install/claude.js';
import { planCodex, writeCodex } from '../../src/install/codex.js';
import { installClaudeSkills } from '../../src/install/claude-skill.js';
import { installCodexSkills } from '../../src/install/codex-skill.js';
import { DEFAULT_CURSOR_UI_FILE_GLOBS, planCursor, writeCursor } from '../../src/install/cursor.js';
import { pinEngineRef, USABL_GATE_WORKFLOW, USABL_GATE_WORKFLOW_PATH } from '../../src/install/ci.js';
import { installCi, USABL_HISTORY_WORKFLOW, USABL_HISTORY_WORKFLOW_PATH } from '../../src/install/history-ci.js';
import { fakeGit } from './fake-git.js';

// Files written by the installers at v0.3.1. Check both workflow digests from that tag
// so the large drafts need not be copied into the fixture.
const installed: Record<string, string> = JSON.parse(readFileSync('fixtures/install/v0.3.1.json', 'utf8'));
const pin = '0123456789abcdef0123456789abcdef01234567';
const config = JSON.stringify({ appBaseUrl: 'http://127.0.0.1:5650' });
const app = { 'usabl.config.json': config, 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }) };

function project(store: Record<string, string>) {
  const fs: InstallFs = {
    readFile: async path => store[path] ?? null,
    glob: async () => [],
    writeFile: async (path, contents) => { store[path] = contents; },
  };
  const doctor = () => collectDoctorReport({
    fs, readWorkflow: fs.readFile, configPath: 'usabl.config.json', env: {},
    gh: { getJson: async () => null },
    probePlaywrightChromium: async () => 'wired',
    probeChromiumSandbox: async () => 'available',
  });
  return { fs, doctor };
}

const targets: [string, string[], (fs: InstallFs) => Promise<InstallResult>][] = [
  ['claude', ['stop-hook'], async fs => writeClaude(fs, await planClaude(fs))],
  ['codex', ['codex-stop-hook'], async fs => writeCodex(fs, await planCodex(fs))],
  ['cursor', ['cursor'], async fs => writeCursor(fs, await planCursor(fs, DEFAULT_CURSOR_UI_FILE_GLOBS))],
  ['claude-skill', ['claude-skill:usabl-check', 'claude-skill:usabl-fix'], installClaudeSkills],
  ['codex-skill', ['codex-skill:usabl-check', 'codex-skill:usabl-fix'], installCodexSkills],
];

it.each(targets)('doctor recognises 0.3.1 and install --%s keeps one copy', async (flag, ids, install) => {
  const store = { ...installed };
  const { fs, doctor } = project(store);
  const before = await doctor();
  const update = await install(fs);
  for (const id of ids) {
    const row = before.find(report => report.id === id);
    expect.soft(row?.state).toBe('wired');
    if (flag !== 'codex') expect.soft(row?.nextStep).toContain('usabl install --' + flag);
  }
  expect(update.exitCode, update.message).toBe(0);
  if (flag === 'codex') {
    expect(update.action).toBe('already-wired');
    expect(store).toEqual(installed);
  } else {
    expect(update.message).toContain('0.3.1');
    expect(update.message).not.toMatch(/npx|downloads|delete|reconcile|add this Stop hook/i);
    const fresh: Record<string, string> = {};
    await install(project(fresh).fs);
    expect(store).toEqual({ ...installed, ...fresh });
  }
  expect((await install(fs)).action).toBe('already-wired');
  const after = await doctor();
  for (const id of ids) {
    const row = after.find(report => report.id === id);
    expect(row?.state).toBe('wired');
    if (flag !== 'codex') expect(row?.nextStep).toBe('');
  }
});

it('doctor recognises 0.3.1 and install --ci updates the report and keeps both pins', async () => {
  const gate = USABL_GATE_WORKFLOW
    .replace('usabl required gate: NO PASS', 'usabl required gate: NOT verified')
    .replace('no blocking checks. See the report for coverage and manual checks.', 'verified. Accessibility and policy both pass for this head.')
    .replace('the build digest this job checked', 'the build digest this job verified');
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  expect(digest(gate)).toBe('42bfd42626e0e44a42de9adb5c3a62102b11a515eee24a471a2b93c4cccc1b15');
  expect(digest(USABL_HISTORY_WORKFLOW)).toBe('35c5f4cd5f1484de13bcabcd07a7a3d7ee8763c0013c3c0e3269f619100f94ee');
  const store = {
    ...app,
    [USABL_GATE_WORKFLOW_PATH]: pinEngineRef(gate, pin),
    [USABL_HISTORY_WORKFLOW_PATH]: pinEngineRef(USABL_HISTORY_WORKFLOW, pin),
  };
  const { fs, doctor } = project(store);
  const rows = await doctor();
  for (const id of ['ci', 'history-ci']) expect(rows.find(row => row.id === id)?.state).toBe('wired');
  const update = await installCi(fs, { kind: 'filled', sha: 'a'.repeat(40), version: '0.4.0' }, fakeGit('main', app));
  expect(update.exitCode).toBe(0);
  expect(store[USABL_GATE_WORKFLOW_PATH]).toBe(pinEngineRef(USABL_GATE_WORKFLOW, pin));
  expect(store[USABL_HISTORY_WORKFLOW_PATH]).toBe(pinEngineRef(USABL_HISTORY_WORKFLOW, pin));
  expect(update.message).toContain('0.3.1');
  expect(update.message).toContain('manual checks');
});

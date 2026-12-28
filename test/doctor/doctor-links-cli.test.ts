/**
 * usabl doctor run through main() in a real temporary folder, where a file doctor reads at a fixed
 * path in the project is a symbolic link, or sits below one. A link that leads out of the folder
 * doctor runs in is never read: the row is unknown, its next step names the path and the link, and
 * no text from the outside file and no name from the outside folder is printed in any row. A link
 * that stays inside the folder works as a real file does. A file the person names, with --config or
 * with USABL_STORAGE_STATE, is read as named.
 *
 * Each outside file and folder holds one marker, so one search of the whole report shows
 * whether any of it is printed.
 * The home folder is empty, and gh is a stand-in that logs its arguments and fails. The sandbox
 * probe answers at once instead of starting Chromium.
 */
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { docsGateWorkflowFor, ENGINE_REF_PLACEHOLDER, gateWorkflowFor, USABL_DOCS_GATE_WORKFLOW_PATH, USABL_GATE_WORKFLOW_PATH } from '../../src/install/ci.js';
import { historyWorkflow, USABL_HISTORY_WORKFLOW_PATH } from '../../src/install/history-ci.js';
import { OutsideProjectError, outsideProjectStep, type OutsideProjectReason } from '../../src/install/project-files.js';
import { makeProjectLinks, type ProjectLinks } from '../support/project-links.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

vi.mock('../../src/doctor/sandbox-probe.js', () => ({ probeChromiumSandbox: async () => 'available' }));

const MARKER = 'usabl-marker-7f3a';
const SHA = 'a'.repeat(40);

const CONFIG = 'usabl.config.json';
const FLOOR = '.usabl-evidence.json';
const WAIVERS = '.usabl-waivers.json';
const ROUTES = 'usabl.routes.json';
const DOCS = 'usabl.docs.json';
const SESSION = '.usabl/session/storage-state.json';
const CODEOWNERS = '.github/CODEOWNERS';

function config(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    appBaseUrl: 'http://127.0.0.1:5173',
    uiFileGlobs: ['src/**'],
    discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
    surfaces: [],
    guardedPaths: ['usabl.config.json'],
    ...extra,
  });
}

function floor(screenId: string): string {
  const entry = { screenId, layer: 'axe', rule: 'color-contrast', elementKey: null, identityBasis: 'count', count: 1 };
  return JSON.stringify({ version: 1, entries: [entry] });
}

const OWNERS = '/usabl.config.json @me\n/.github/ @me\n';
const DOCS_MANIFEST = JSON.stringify({
  format: 'html',
  docsBaseUrl: 'http://127.0.0.1:8000',
  builtRoot: 'build',
  buildCommand: null,
  pages: [{ pageId: MARKER, url: `/${MARKER}.html`, assemblyFile: `docs/${MARKER}.md`, sources: [`docs/${MARKER}.md`] }],
  sharedGlobs: [],
});
const STORAGE_STATE = JSON.stringify({ cookies: [{ name: MARKER, value: MARKER, expires: -1 }], origins: [] });
const pinned = (workflow: string): string => workflow.split(ENGINE_REF_PLACEHOLDER).join(SHA);

interface FixedFile {
  // The path doctor reads.
  file: string;
  // The start of the label of each row that depends on the file.
  rows: string[];
  // Other files the project needs for those rows to read this one.
  setup: Record<string, string>;
  // The file in the format doctor reads, with the marker in every value doctor could print.
  real: string;
  // The folders above the file that a case makes a link, shortest first.
  folders: string[];
}

const FIXED: FixedFile[] = [
  {
    file: CONFIG,
    rows: ['usabl config', 'readiness signals', 'cursor stop hook', 'policy scope'],
    setup: { [CODEOWNERS]: OWNERS },
    real: config({ guardedPaths: [`policy/${MARKER}`], surfaces: [{ id: MARKER, url: `http://127.0.0.1:5173/${MARKER}`, files: [`src/${MARKER}.tsx`] }] }),
    folders: [],
  },
  { file: FLOOR, rows: ['evidence floor', 'readiness signals'], setup: { [CONFIG]: config() }, real: floor(MARKER), folders: [] },
  { file: WAIVERS, rows: ['waiver ledger'], setup: { [CONFIG]: config() }, real: JSON.stringify({ version: 1, waivers: [] }), folders: [] },
  {
    file: ROUTES,
    rows: ['route manifest'],
    setup: { [CONFIG]: config() },
    real: JSON.stringify({ routes: [{ screenId: MARKER, url: `/${MARKER}`, entryFile: null }] }),
    folders: [],
  },
  { file: DOCS, rows: ['usabl config'], setup: { [CONFIG]: config({ uiFileGlobs: [] }) }, real: DOCS_MANIFEST, folders: [] },
  { file: SESSION, rows: ['authenticated session'], setup: { [CONFIG]: config() }, real: STORAGE_STATE, folders: ['.usabl', '.usabl/session'] },
  {
    file: CODEOWNERS,
    rows: ['workflow owners', 'policy scope'],
    setup: { [CONFIG]: config() },
    real: `/${MARKER}/one.txt @${MARKER}\n${MARKER}\n/.github/workflows/ @me\n`,
    folders: ['.github'],
  },
  {
    file: USABL_GATE_WORKFLOW_PATH,
    rows: ['ci gate workflow', 'required check', 'branch protection'],
    setup: { [CONFIG]: config() },
    real: pinned(gateWorkflowFor(MARKER)),
    folders: ['.github', '.github/workflows'],
  },
  {
    file: USABL_DOCS_GATE_WORKFLOW_PATH,
    rows: ['ci docs gate workflow', 'required check', 'branch protection'],
    setup: { [CONFIG]: config() },
    real: pinned(docsGateWorkflowFor(MARKER)),
    folders: ['.github', '.github/workflows'],
  },
  {
    file: USABL_HISTORY_WORKFLOW_PATH,
    rows: ['ci history workflow', 'required check'],
    setup: { [CONFIG]: config() },
    real: pinned(historyWorkflow(MARKER)),
    folders: ['.github', '.github/workflows'],
  },
];

// Outside files that are not in the format doctor reads. Each one makes a different reader fail.
const TEXT_FILE = `//registry.example.invalid/:_authToken=${MARKER}\npassword = ${MARKER}\n${MARKER}\n`;
const JSON_FILE = `{"${MARKER}":"${MARKER}","version":"${MARKER}"}\n`;

describe('usabl doctor with symbolic links at the files it reads', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  let h: ProjectLinks;
  let ghLog: string;

  beforeEach(async () => {
    h = await makeProjectLinks('usabl-doctor-links-');
    const tools = join(h.base, 'tools');
    await mkdir(join(h.base, 'home'));
    await mkdir(tools);
    ghLog = join(h.base, 'gh.log');
    await writeFile(ghLog, '');
    await writeFile(join(tools, 'gh'), `#!/bin/sh\necho "$*" >> '${ghLog}'\necho 'gh: not logged in' >&2\nexit 4\n`);
    await chmod(join(tools, 'gh'), 0o755);
    vi.stubEnv('PATH', [tools, process.env['PATH'] ?? ''].join(delimiter));
    vi.stubEnv('HOME', join(h.base, 'home'));
    vi.stubEnv('USABL_STORAGE_STATE', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await h.cleanup();
  });

  interface Row {
    state: string;
    label: string;
    step: string;
  }

  function rowsOf(out: string): Row[] {
    const lines = out.split('\n');
    return lines.flatMap((line, at) => {
      const found = /^ {2}\[(wired|missing|drifted|unknown)\] (.*)$/.exec(line);
      return found === null ? [] : [{ state: found[1] ?? '', label: found[2] ?? '', step: (lines[at + 1] ?? '').trim() }];
    });
  }

  function row(out: string, label: string): Row {
    const found = rowsOf(out).filter((candidate) => candidate.label.startsWith(label));
    expect(found, `rows that start with ${label}`).toHaveLength(1);
    return found[0]!;
  }

  // Runs doctor in the project. The report always prints in full with exit 0, and nothing in it, or
  // in what usabl asks GitHub, holds the marker or the outside folder's path.
  async function doctor(args: string[] = []): Promise<string> {
    const { code, out } = await h.run(h.project, ['doctor', ...args]);
    expect(code).toBe(0);
    expect(out).not.toContain(MARKER);
    expect(out).not.toContain(h.outside);
    expect(await readFile(ghLog, 'utf8')).not.toContain(MARKER);
    expect(rowsOf(out).length).toBeGreaterThanOrEqual(20);
    expect(out).toContain('optional engines');
    return out;
  }

  // Every row that depends on the file is unknown, with the step the install surface rows use. With a
  // link at a folder above the workflow files, two rows name another path below the same link: the
  // required check row names all the files, and the branch rule row names the app gate it looks for first.
  function expectRefused(out: string, target: FixedFile, link: string, reason: OutsideProjectReason): void {
    const step = (path: string): string => outsideProjectStep(new OutsideProjectError(path, link, reason));
    for (const label of target.rows) {
      const found = row(out, label);
      const named =
        link === target.file || !target.file.startsWith('.github/workflows/')
          ? target.file
          : label === 'required check'
            ? '.github/workflows/*.yml'
            : label === 'branch protection'
              ? USABL_GATE_WORKFLOW_PATH
              : target.file;
      expect(found, label).toEqual({ state: 'unknown', label: found.label, step: step(named) });
    }
  }

  describe.each(FIXED)('$file', (target) => {
    it.each([
      { kind: 'a text file', contents: TEXT_FILE },
      { kind: 'a JSON file', contents: JSON_FILE },
      { kind: 'a file in the format doctor reads', contents: target.real },
    ])('is not read when it is a link out to $kind', async ({ contents }) => {
      await h.put(h.project, target.setup);
      await h.put(h.outside, { [`${MARKER}.txt`]: contents });
      await chmod(join(h.outside, `${MARKER}.txt`), 0o600);
      await h.link(target.file, join(h.outside, `${MARKER}.txt`));
      const before = await h.tree(h.outside);

      const out = await doctor();

      expectRefused(out, target, target.file, 'leaves');
      expect(await h.tree(h.outside)).toEqual(before);
    });

    it.each(target.folders)('is not read when %s is a folder link out', async (folder) => {
      await h.put(h.project, target.setup);
      const below = relative(folder, target.file);
      const workflows = relative(folder, '.github/workflows');
      await h.put(h.outside, { [below]: target.real });
      // A name in the outside folder is not printed either.
      if (folder.startsWith('.github')) await h.put(h.outside, { [join(workflows, `${MARKER}.yml`)]: TEXT_FILE });
      await h.link(folder, h.outside);

      expectRefused(await doctor(), target, folder, 'leaves');
    });

    it('is not read when it is a link to a path that does not exist', async () => {
      await h.put(h.project, target.setup);
      await h.link(target.file, join(h.outside, `${MARKER}.gone`));

      expectRefused(await doctor(), target, target.file, 'dangling');
    });

    it('is not read when it is a link into the Git folder', async () => {
      await h.put(h.project, { ...target.setup, '.git/info/usabl-probe': target.real });
      await h.link(target.file, relative(dirname(target.file), '.git/info/usabl-probe'));

      expectRefused(await doctor(), target, target.file, 'git-folder');
    });

    it('is read as before when it is a link that stays inside the project', async () => {
      const inside = target.real.split(MARKER).join('inside');
      const plain = join(h.base, 'plain');
      await h.put(plain, { ...target.setup, [target.file]: inside });
      await chmod(join(plain, target.file), 0o600);
      const expected = await h.run(plain, ['doctor']);
      for (const label of target.rows.filter((name) => !name.startsWith('required check'))) {
        expect(row(expected.out, label).step).not.toContain('symbolic link');
      }

      await h.put(h.project, { ...target.setup, 'store/real-file': inside });
      await chmod(join(h.project, 'store/real-file'), 0o600);
      await h.link(target.file, relative(dirname(target.file), 'store/real-file'));

      expect((await h.run(h.project, ['doctor'])).out).toBe(expected.out);
    });
  });

  it('counts a refused row as unknown and prints every other row', async () => {
    await h.put(h.project, { [CONFIG]: config(), [ROUTES]: JSON.stringify({ routes: [] }) });
    const before = rowsOf(await doctor());
    await h.put(h.outside, { 'owners.txt': TEXT_FILE });
    await h.link(CODEOWNERS, join(h.outside, 'owners.txt'));

    const after = rowsOf(await doctor());

    expect(after.map((found) => found.label)).toEqual(before.map((found) => found.label));
    const changed = after.filter((found, at) => found.state !== before[at]?.state).map((found) => found.label.split(' (')[0]);
    expect(changed).toEqual(['workflow owners', 'policy scope']);
  });

  it('prints no name from a folder .github/workflows leads out to in the workflow owners row', async () => {
    await h.put(h.project, { [CONFIG]: config(), [CODEOWNERS]: '/src/ @me\n' });
    await h.put(h.outside, { [`${MARKER}.yml`]: 'name: x\n' });
    await h.link('.github/workflows', h.outside);

    const out = await doctor();

    const step = outsideProjectStep(new OutsideProjectError('.github/workflows/*.yml', '.github/workflows', 'leaves'));
    expect(row(out, 'workflow owners')).toMatchObject({ state: 'unknown', step });
    expect(row(out, 'required check')).toMatchObject({ state: 'unknown', step });
  });

  it('prints no name from a folder a guardedPaths glob reaches through a link out', async () => {
    await h.put(h.project, { [CONFIG]: config({ guardedPaths: ['policy/*.txt'] }), [CODEOWNERS]: '/src/ @me\n' });
    await h.put(h.outside, { [`${MARKER}.txt`]: 'x\n' });
    await h.link('policy', h.outside);

    expect(['drifted', 'unknown']).toContain(row(await doctor(), 'policy scope').state);
  });

  it('reads the docs manifest for the readiness row only inside the project', async () => {
    await h.put(h.project, { [CONFIG]: config(), [FLOOR]: floor('home') });
    await h.put(h.outside, { 'docs.json': DOCS_MANIFEST });
    await h.link(DOCS, join(h.outside, 'docs.json'));

    const step = outsideProjectStep(new OutsideProjectError(DOCS, DOCS, 'leaves'));
    expect(row(await doctor(), 'readiness signals')).toMatchObject({ state: 'unknown', step });
  });

  it('reports the overdue debt policy unknown when the floor that holds the due dates is a link out', async () => {
    await h.put(h.project, { [CONFIG]: config({ debtPolicy: { enforce: true } }) });
    await h.put(h.outside, { 'floor.json': floor(MARKER) });
    await h.link(FLOOR, join(h.outside, 'floor.json'));

    const step = outsideProjectStep(new OutsideProjectError(FLOOR, FLOOR, 'leaves'));
    expect(row(await doctor(), 'overdue debt policy')).toMatchObject({ state: 'unknown', step });
  });

  it('says it cannot read the engines block when the config is a link out', async () => {
    await h.put(h.outside, { 'config.json': config({ engines: { deque: { enabled: true } } }) });
    await h.link(CONFIG, join(h.outside, 'config.json'));

    const out = await doctor();

    expect(out).toMatch(/\[unknown\] deque/);
    expect(out).toMatch(/\[unknown\] evinced/);
  });

  it('names a link out at an engine switch file, and says nothing about a link to nothing there', async () => {
    await h.put(h.project, { [CONFIG]: config({ engines: { deque: { enabled: true } } }) });
    await h.put(h.outside, { 'rules.json': JSON_FILE });
    await h.link('axe-ruleset.json', join(h.outside, 'rules.json'));
    expect(await doctor()).toContain('axe-ruleset.json is a symbolic link that leads out of this folder and is not in guardedPaths');

    await rm(join(h.project, 'axe-ruleset.json'));
    await h.link('axe-ruleset.json', join(h.outside, 'gone.json'));
    expect(await doctor()).not.toContain('axe-ruleset.json');
  });

  it('does not read the router file through a link out, and gives the step for a router it cannot read', async () => {
    await h.put(h.project, { [CONFIG]: config() });
    await h.put(h.outside, { 'routes.tsx': `export const routes = [{ path: '/${MARKER}', element: null }];\n` });
    await h.link('src/routes.tsx', join(h.outside, 'routes.tsx'));

    const found = row(await doctor(), 'route manifest');

    expect(found.state).toBe('missing');
    expect(found.step).toContain('If init reads no route from the router file');
  });

  it('reads a router file the config names with .. as before when no link is there', async () => {
    const app = join(h.base, 'app');
    await h.put(h.base, { 'shared/routes.tsx': 'export const nothing = 1;\n' });
    await h.put(app, { [CONFIG]: config({ discovery: { routerFile: '../shared/routes.tsx', wideBlastGlobs: [] } }) });

    expect(row((await h.run(app, ['doctor'])).out, 'route manifest').step).toContain('because it reads no route from the router file');
  });

  it('reads a config the person names with --config as named, also through a link out', async () => {
    await h.put(h.outside, { 'named.json': config() });
    await h.link('named.json', join(h.outside, 'named.json'));

    const out = await doctor(['--config', 'named.json']);

    expect(row(out, 'usabl config')).toMatchObject({ state: 'wired', step: 'no action' });
    expect(row(out, 'readiness signals')).toMatchObject({ state: 'wired', step: 'no action' });
  });

  it('reads the session USABL_STORAGE_STATE names as named, also through a link out', async () => {
    await h.put(h.outside, { 'state.json': STORAGE_STATE });
    await chmod(join(h.outside, 'state.json'), 0o600);
    await h.link('state.json', join(h.outside, 'state.json'));
    vi.stubEnv('USABL_STORAGE_STATE', 'state.json');

    expect(row(await doctor(), 'authenticated session').state).not.toBe('unknown');
  });

  describe('usabl install --branch-rule', () => {
    it.each([
      { file: USABL_GATE_WORKFLOW_PATH, workflow: gateWorkflowFor(MARKER) },
      { file: USABL_DOCS_GATE_WORKFLOW_PATH, workflow: docsGateWorkflowFor(MARKER) },
    ])('does not read $file through a link out, and never asks GitHub about the branch it names', async ({ file, workflow }) => {
      await h.put(h.outside, { 'gate.yml': workflow });
      await h.link(file, join(h.outside, 'gate.yml'));

      const { code, out } = await h.run(h.project, ['install', '--branch-rule']);

      expect(code).toBe(2);
      expect(out).toContain('cannot verify');
      expect(out).toContain(`${file} is a symbolic link that leads out of this folder`);
      expect(out).toContain(`Replace ${file} with a real file inside this folder, then run "usabl install --branch-rule" again.`);
      expect(out).not.toContain(MARKER);
      expect(out).not.toContain('EUSABL');
      expect(await readFile(ghLog, 'utf8')).not.toContain(MARKER);
    });

    it('reads the branch through a link that stays inside the project', async () => {
      await h.put(h.project, { 'store/gate.yml': gateWorkflowFor('trunk') });
      await h.link(USABL_GATE_WORKFLOW_PATH, '../../store/gate.yml');

      const { out } = await h.run(h.project, ['install', '--branch-rule']);

      expect(out).toContain('trunk');
      expect(out).not.toContain('assumed');
    });
  });
});

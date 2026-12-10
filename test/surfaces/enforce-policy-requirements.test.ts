/**
 * The CI policy check loads the design requirements at the pull request's head when the pull
 * request changes what the requirements loader reads: a requirement file, or the config entry that
 * names the folder. It loads them from git objects with the loader and limits the judge uses at the
 * base. When they do not load, it blocks with exit 3, which no approval clears, and names each file
 * and its error. A pull request that leaves the requirements alone is decided as before.
 *
 * These tests run the command line on real git repositories in a temporary folder. The trusted ref
 * has no CODEOWNERS file, so a pull request this check does not block stops at the approval step
 * with exit 2 and "missing .github/CODEOWNERS".
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

const execFileAsync = promisify(execFile);
let root = '';

vi.mock('../../src/deps/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/deps/git.js')>();
  return { ...actual, makeGitReader: () => actual.makeGitReader({ cwd: root }) };
});

const { main } = await import('../../src/cli.js');

async function git(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd: root, encoding: 'utf8' });
  return stdout.trim();
}

async function write(path: string, contents: string): Promise<void> {
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), contents);
}

const RESULT = JSON.stringify({
  schemaVersion: 'usabl.result.v1',
  verdict: 'approval_required',
  summary: 'approval required: 1 guarded path(s) changed',
  screens: [],
  coverage: { changedFiles: [], affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: true },
  findings: [],
  receipt: null,
  dirtyGuardedPaths: [],
  exitCode: 2,
  accessibilityVerdict: null,
  accessibilityExitCode: 0,
  paidDownCount: 0,
  floorHeadroom: [],
  floorUnconfirmed: [],
});

const requirement = (id: string, note = 'welcome heading'): string =>
  [
    `  - id: ${id}`,
    '    kind: content',
    '    surface: home',
    `    description: ${note}`,
    '    assertion:',
    '      type: content',
    '      selector: h1',
    '      expectedText: Welcome',
    '    approved: true',
  ].join('\n');
const goodYaml = (id = 'home-welcome', note?: string): string => `version: 1\nrequirements:\n${requirement(id, note)}\n`;
const badYaml = (id = 'home-welcome'): string => `${goodYaml(id)}  broken: [1, 2\n`;

const config = (requirements?: string): string =>
  JSON.stringify(requirements === undefined ? { guardedPaths: [] } : { guardedPaths: [], requirements });

const eventEnv = process.env.GITHUB_EVENT_PATH;
const stdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');

afterEach(async () => {
  vi.restoreAllMocks();
  if (eventEnv === undefined) delete process.env.GITHUB_EVENT_PATH;
  else process.env.GITHUB_EVENT_PATH = eventEnv;
  if (stdinDescriptor !== undefined) Object.defineProperty(process, 'stdin', stdinDescriptor);
  await rm(root, { recursive: true, force: true });
});

// Commits `base` as the trusted ref and `head` on top (null deletes a file), then runs enforce policy.
async function enforce(
  base: Record<string, string>,
  head: Record<string, string | null>,
): Promise<{ code: number; printed: string }> {
  root = await mkdtemp(join(tmpdir(), 'usabl-enforce-requirements-'));
  await git(['init', '--initial-branch=main']);
  await git(['config', 'user.name', 'Test User']);
  await git(['config', 'user.email', 'test@example.com']);
  for (const [path, text] of Object.entries(base)) await write(path, text);
  await git(['add', '-A']);
  await git(['commit', '-m', 'trusted']);
  const trusted = await git(['rev-parse', 'HEAD']);
  for (const [path, text] of Object.entries(head)) {
    if (text === null) await git(['rm', '-q', path]);
    else await write(path, text);
  }
  await git(['add', '-A']);
  await git(['commit', '-m', 'head']);
  const headSha = await git(['rev-parse', 'HEAD']);

  // Written after the commits, so it is in neither ref.
  const eventPath = join(root, 'event.json');
  await writeFile(eventPath, JSON.stringify({ pull_request: { number: 7, user: { login: 'author' }, head: { sha: headSha } } }));
  process.env.GITHUB_EVENT_PATH = eventPath;
  Object.defineProperty(process, 'stdin', { value: Readable.from([RESULT]), configurable: true });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const code = await main(['enforce', 'policy', '--trusted-ref', trusted]);
  return { code, printed: stdout.mock.calls.map((call) => String(call[0])).join('') };
}

const HEAD_BLOCK = 'do not load at the head of this pull request';

function expectApprovalPath(outcome: { code: number; printed: string }): void {
  expect(outcome.printed).not.toContain(HEAD_BLOCK);
  expect(outcome.printed).toContain('missing .github/CODEOWNERS');
  expect(outcome.code).toBe(2);
}

describe('enforce policy loads the requirements a pull request changes at its head', { timeout: 60_000 }, () => {
  it('blocks a head that breaks a requirements file, with exit 3', async () => {
    const outcome = await enforce(
      { 'usabl.config.json': config('reqs'), 'reqs/home.yaml': goodYaml() },
      { 'reqs/home.yaml': badYaml() },
    );

    expect(outcome.code).toBe(3);
    expect(outcome.printed).toContain(HEAD_BLOCK);
    expect(outcome.printed).toContain('reqs/home.yaml');
    expect(outcome.printed).toContain('intake YAML is invalid');
    expect(outcome.printed).not.toContain('missing .github/CODEOWNERS');
  });

  it('names each file that does not load, not only the first', async () => {
    const outcome = await enforce(
      { 'usabl.config.json': config('reqs'), 'reqs/a.yaml': goodYaml('a'), 'reqs/b.yaml': goodYaml('b') },
      { 'reqs/a.yaml': badYaml('a'), 'reqs/b.yaml': 'version: 2\nrequirements: []\n' },
    );

    expect(outcome.code).toBe(3);
    expect(outcome.printed).toContain('reqs/a.yaml');
    expect(outcome.printed).toContain('reqs/b.yaml');
  });

  it('names a requirement id that two files repeat, when each file loads on its own', async () => {
    const outcome = await enforce(
      { 'usabl.config.json': config('reqs'), 'reqs/a.yaml': goodYaml('a') },
      { 'reqs/b.yaml': goodYaml('a', 'a second copy') },
    );

    expect(outcome.code).toBe(3);
    expect(outcome.printed).toContain(HEAD_BLOCK);
    expect(outcome.printed).toContain('reqs/a.yaml');
    expect(outcome.printed).toContain('reqs/b.yaml');
  });

  it('blocks a head file over the size limit the judge uses', async () => {
    const outcome = await enforce(
      { 'usabl.config.json': config('reqs'), 'reqs/home.yaml': goodYaml() },
      { 'reqs/home.yaml': `${goodYaml()}${'#'.repeat(140_000)}\n` },
    );

    expect(outcome.code).toBe(3);
    expect(outcome.printed).toContain('reqs/home.yaml');
  });

  it('blocks a head that deletes the last requirements file', async () => {
    const outcome = await enforce(
      { 'usabl.config.json': config('reqs'), 'reqs/home.yaml': goodYaml() },
      { 'reqs/home.yaml': null },
    );

    expect(outcome.code).toBe(3);
    expect(outcome.printed).toContain('no yaml files');
  });

  it('blocks a config change that names a folder with no requirements at the head', async () => {
    const outcome = await enforce(
      { 'usabl.config.json': config('reqs'), 'reqs/home.yaml': goodYaml() },
      { 'usabl.config.json': config('design/reqs') },
    );

    expect(outcome.code).toBe(3);
    expect(outcome.printed).toContain('design/reqs');
  });

  it('blocks a config change that first names requirements, when they do not load', async () => {
    const outcome = await enforce({ 'usabl.config.json': config() }, { 'usabl.config.json': config('reqs'), 'reqs/home.yaml': badYaml() });

    expect(outcome.code).toBe(3);
    expect(outcome.printed).toContain('reqs/home.yaml');
  });

  it('never prints a secret the broken file holds', async () => {
    const outcome = await enforce(
      { 'usabl.config.json': config('reqs'), 'reqs/home.yaml': goodYaml() },
      { 'reqs/home.yaml': `${goodYaml()}  note: token=SECRETPOISON\n  broken: [1, 2\n` },
    );

    expect(outcome.code).toBe(3);
    expect(outcome.printed).toContain('reqs/home.yaml');
    expect(outcome.printed).not.toContain('SECRETPOISON');
  });

  it('names at most twenty files and counts the rest', async () => {
    const base: Record<string, string> = { 'usabl.config.json': config('reqs') };
    const head: Record<string, string> = {};
    for (let index = 0; index < 23; index += 1) {
      const name = `reqs/r${String(index).padStart(2, '0')}.yaml`;
      base[name] = goodYaml(`r${String(index)}`);
      head[name] = badYaml(`r${String(index)}`);
    }
    const outcome = await enforce(base, head);

    expect(outcome.code).toBe(3);
    expect(outcome.printed).toContain('reqs/r19.yaml');
    expect(outcome.printed).not.toContain('reqs/r20.yaml');
    expect(outcome.printed).toContain('3 more files do not load');
  });
});

describe('enforce policy decides as before when the requirements did not change', { timeout: 60_000 }, () => {
  it('asks for approval of a head whose requirements load', async () => {
    expectApprovalPath(
      await enforce(
        { 'usabl.config.json': config('reqs'), 'reqs/home.yaml': goodYaml() },
        { 'reqs/home.yaml': goodYaml('home-welcome', 'the welcome heading') },
      ),
    );
  });

  it('asks for approval of a repair of requirements that do not load at the base', async () => {
    expectApprovalPath(
      await enforce({ 'usabl.config.json': config('reqs'), 'reqs/home.yaml': badYaml() }, { 'reqs/home.yaml': goodYaml() }),
    );
  });

  it('asks for approval of a config change that leaves the requirements entry as it was on a broken base', async () => {
    const outcome = await enforce(
      { 'usabl.config.json': config('reqs'), 'reqs/home.yaml': badYaml() },
      { 'usabl.config.json': JSON.stringify({ guardedPaths: ['policy.txt'], requirements: 'reqs' }) },
    );

    expectApprovalPath(outcome);
  });

  it('asks for approval of a file under the requirements folder that the loader does not read, on a broken base', async () => {
    expectApprovalPath(
      await enforce({ 'usabl.config.json': config('reqs'), 'reqs/home.yaml': badYaml() }, { 'reqs/README.md': '# notes\n' }),
    );
  });

  it('asks for approval of a config the head made unreadable, as for any other config change', async () => {
    // Without a readable config at the head, usabl cannot tell which folder the head names. The
    // change is still a change to a guarded file, so it needs an approval as before.
    expectApprovalPath(
      await enforce({ 'usabl.config.json': config('reqs'), 'reqs/home.yaml': goodYaml() }, { 'usabl.config.json': '{ not json' }),
    );
  });

  it('reads no policy change when no guarded file changed, on a broken base', async () => {
    const outcome = await enforce({ 'usabl.config.json': config('reqs'), 'reqs/home.yaml': badYaml() }, { 'README.md': '# app\n' });

    expect(outcome.printed).toContain('no policy change');
    expect(outcome.code).toBe(0);
  });
});

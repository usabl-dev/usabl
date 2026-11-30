/**
 * The checkout state facts the Stop hook stores at the first stop of a session, and the decision a
 * later stop makes from them. A change is drift only when it can make more tracked files read as
 * left out on purpose: both sets of sparse patterns are applied to the same files, and a submodule
 * folder is drift only when it held something at the start and is empty now. Facts usabl cannot
 * read, or a name it does not know, are drift.
 *
 * Real git in a temporary folder, with a global config of the test's own.
 */
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeGitReader } from '../../src/deps/git.js';
import { checkoutDrift } from '../../src/trust/checkout-drift.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const execFileAsync = promisify(execFile);

const SPARSE = '.git/info/sparse-checkout';
const SUBMODULES = '.git/modules';
const BOTH = [SPARSE, SUBMODULES];

let repo = '';
let home = '';
const savedEnv: Record<string, string | undefined> = {};

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' });
  return stdout;
}

async function git(...args: string[]): Promise<string> {
  return gitIn(repo, ...args);
}

async function write(path: string, text: string, base: string = repo): Promise<void> {
  await mkdir(join(base, path, '..'), { recursive: true });
  await writeFile(join(base, path), text);
}

async function newRepo(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await gitIn(path, 'init', '-q', '--initial-branch=main');
  await gitIn(path, 'config', 'user.name', 'Test User');
  await gitIn(path, 'config', 'user.email', 'test@example.invalid');
}

async function commitAll(message = 'commit', cwd: string = repo): Promise<void> {
  await gitIn(cwd, 'add', '-A');
  await gitIn(cwd, 'commit', '-q', '-m', message);
}

async function facts(cwd: string = repo): Promise<string> {
  const read = await makeGitReader({ cwd }).checkoutFacts();
  expect(read.facts).not.toBeNull();
  return read.facts ?? '';
}

/** The names that drift from the start facts, judged with the facts read now. */
async function driftFrom(start: string, names: string[] = BOTH): Promise<string[]> {
  return checkoutDrift(makeGitReader({ cwd: repo }), start, await facts(), names);
}

async function empty(folder: string): Promise<void> {
  for (const name of await readdir(folder)) {
    await rm(join(folder, name), { recursive: true, force: true });
  }
}

async function addSubmodule(): Promise<void> {
  const lib = join(home, 'lib-source');
  await newRepo(lib);
  await write('ui/Lib.tsx', 'export const Lib = 1;\n', lib);
  await commitAll('lib', lib);
  await git('submodule', 'add', '-q', lib, 'lib');
  await git('commit', '-q', '-m', 'add the submodule');
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-checkout-drift-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n[protocol "file"]\n\tallow = always\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-checkout-drift-')));
  await newRepo(repo);
  await write('src/App.tsx', 'export const App = 1;\n');
  await write('src/a/Deep.tsx', 'export const Deep = 1;\n');
  await write('docs/Guide.md', 'guide\n');
  await write('top.txt', 'top\n');
  await commitAll('base');
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe('the checkout state facts', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('come from the same read as the state, and name the top repository even with no sparse checkout', async () => {
    const reader = makeGitReader({ cwd: repo });
    const read = await reader.checkoutFacts();
    expect(read.state).toEqual(await reader.checkoutState());
    const parsed = JSON.parse(read.facts ?? '{}') as { format: number; repositories: Array<{ prefix: string; base: string; sparse: boolean }>; submodules: unknown[] };
    expect(parsed.format).toBe(1);
    expect(parsed.repositories).toEqual([expect.objectContaining({ prefix: '', base: 'HEAD', sparse: false })]);
    expect(parsed.submodules).toEqual([]);
  });

  it('hold the pattern file bytes, so a later stop can apply the start patterns', async () => {
    await git('sparse-checkout', 'set', '--no-cone', '/*', '!/docs/');
    const parsed = JSON.parse(await facts()) as { repositories: Array<{ bytes: string }> };
    expect(Buffer.from(parsed.repositories[0]?.bytes ?? '', 'base64').toString('utf8')).toBe('/*\n!/docs/\n');
  });

  it('read the same on two reads of a state that does not change', async () => {
    await addSubmodule();
    await git('sparse-checkout', 'set', '--cone', 'src');
    expect(await facts()).toBe(await facts());
  });
});

describe('a sparse checkout change judged from the start facts', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('is not drift when the patterns select one more folder', async () => {
    await git('sparse-checkout', 'set', '--cone', 'src');
    const start = await facts();
    await git('sparse-checkout', 'add', 'docs');
    expect(await driftFrom(start)).toEqual([]);
  });

  it('is not drift when sparse checkout is turned off', async () => {
    await git('sparse-checkout', 'set', '--cone', 'src');
    const start = await facts();
    await git('sparse-checkout', 'disable');
    expect(await driftFrom(start)).toEqual([]);
  });

  it('is drift when cone mode alone is turned off, even when the same patterns select the same files', async () => {
    await git('sparse-checkout', 'set', '--cone', 'src/a');
    const start = await facts();
    await git('config', '--worktree', 'core.sparseCheckoutCone', 'false');
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });

  it('is drift when the patterns leave out a file they held, in cone mode and not', async () => {
    await git('sparse-checkout', 'set', '--cone', 'src', 'docs');
    const cone = await facts();
    await git('sparse-checkout', 'set', '--cone', 'docs');
    expect(await driftFrom(cone)).toEqual([SPARSE]);
    await git('sparse-checkout', 'set', '--no-cone', '/*');
    const full = await facts();
    await write(SPARSE, '/*\n!/src/a/Deep.tsx\n');
    expect(await driftFrom(full)).toEqual([SPARSE]);
  });

  it('is drift when a cone start with no /* line is read without cone mode now', async () => {
    await git('sparse-checkout', 'set', '--no-cone', '/src/');
    await git('sparse-checkout', 'reapply', '--cone');
    const start = await facts();
    await git('sparse-checkout', 'reapply', '--no-cone');
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });

  it('reads every root file as inside a cone start, so a root file left out now is drift', async () => {
    await git('sparse-checkout', 'set', '--no-cone', '/src/');
    await git('sparse-checkout', 'reapply', '--cone');
    const start = await facts();
    // git does not read this file in cone mode, so it reads it as full patterns: top.txt is out.
    await write(SPARSE, '/src/\n!/top.txt\n');
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });

  it('is not drift when cone patterns git reads in cone mode select more, a parent folder included', async () => {
    await write(SPARSE, '/*\n!/*/\n/src/\n!/src/*/\n/src/a/\n');
    await git('config', 'core.sparseCheckout', 'true');
    await git('config', 'core.sparseCheckoutCone', 'true');
    const start = await facts();
    await write(SPARSE, '/*\n!/*/\n/src/\n/docs/\n');
    expect(await driftFrom(start)).toEqual([]);
    await write(SPARSE, '/*\n!/*/\n/src/\n!/src/*/\n');
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });

  it('reads the start patterns as git reads the pattern file, past a byte order mark', async () => {
    await git('sparse-checkout', 'set', '--no-cone', '/*');
    await write(SPARSE, '\u{FEFF}/*\n');
    const start = await facts();
    await write(SPARSE, '/*\n!/src/App.tsx\n');
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });

  it('reads the patterns as git reads the pattern file, without comments or trailing spaces', async () => {
    await git('sparse-checkout', 'set', '--no-cone', '/*', '!/docs/');
    await write(SPARSE, '/*\r\n!/docs/  \r\n# a comment\n\n');
    const start = await facts();
    await write(SPARSE, '/*\n!/docs/\n');
    expect(await driftFrom(start)).toEqual([]);
  });

  it('is drift when sparse checkout is turned on', async () => {
    const start = await facts();
    await git('config', 'core.sparseCheckout', 'true');
    await write(SPARSE, '/*\n');
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });

  it('is drift when the pattern file is emptied, replaced by a folder, or replaced by a link', async () => {
    await git('sparse-checkout', 'set', '--no-cone', '/*', '!/docs/');
    const start = await facts();
    await writeFile(join(repo, SPARSE), '');
    expect(await driftFrom(start)).toEqual([SPARSE]);
    await rm(join(repo, SPARSE));
    await mkdir(join(repo, SPARSE));
    expect(await driftFrom(start)).toEqual([SPARSE]);
    await rm(join(repo, SPARSE), { recursive: true });
    await write('patterns', '/*\n!/docs/\n', home);
    await symlink(join(home, 'patterns'), join(repo, SPARSE));
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });

  it('is drift when the pattern file cannot be read', async () => {
    if (process.getuid?.() === 0) return;
    await git('sparse-checkout', 'set', '--no-cone', '/*', '!/docs/');
    const start = await facts();
    await write(SPARSE, '/*\n');
    await chmod(join(repo, SPARSE), 0o000);
    try {
      expect(await driftFrom(start)).toEqual([SPARSE]);
    } finally {
      await chmod(join(repo, SPARSE), 0o644);
    }
  });

  it('is drift when the start patterns were not a file of patterns and sparse checkout stays on', async () => {
    await git('sparse-checkout', 'set', '--no-cone', '/*');
    await writeFile(join(repo, SPARSE), '# no pattern line\n');
    const start = await facts();
    await write(SPARSE, '/*\n');
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });

  it('applies both sets of patterns to files a commit adds after the start', async () => {
    await git('sparse-checkout', 'set', '--no-cone', '/*');
    const start = await facts();
    await write(SPARSE, '/*\n!/src/later/\n');
    expect(await driftFrom(start)).toEqual([]);
    await write('src/later/Page.tsx', 'export const Page = 1;\n');
    // git adds a path outside the sparse set only when told to.
    await git('add', '--sparse', 'src/later/Page.tsx');
    await git('commit', '-q', '-m', 'a new page');
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });

  it('judges the patterns inside a submodule against that submodule, under its path', async () => {
    await addSubmodule();
    await gitIn(join(repo, 'lib'), 'sparse-checkout', 'set', '--no-cone', '/*');
    const start = await facts();
    await gitIn(join(repo, 'lib'), 'sparse-checkout', 'set', '--no-cone', '/*', '!/ui/');
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });

  it('is drift when sparse checkout is turned on in a submodule the start facts do not hold', async () => {
    await addSubmodule();
    await git('submodule', 'deinit', '-q', '-f', 'lib');
    const start = await facts();
    await git('submodule', 'update', '-q', '--init');
    expect(await driftFrom(start)).toEqual([]);
    await gitIn(join(repo, 'lib'), 'sparse-checkout', 'set', '--no-cone', '/*');
    expect(await driftFrom(start)).toEqual([SPARSE]);
  });
});

describe('a submodule folder change judged from the start facts', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('is drift when a folder that held its repository is empty now', async () => {
    await addSubmodule();
    const start = await facts();
    await empty(join(repo, 'lib'));
    expect(await driftFrom(start)).toEqual([SUBMODULES]);
  });

  it('is drift when a folder that was missing at the start is empty now', async () => {
    await addSubmodule();
    await git('submodule', 'deinit', '-q', '-f', 'lib');
    await rm(join(repo, 'lib'), { recursive: true });
    const start = await facts();
    await mkdir(join(repo, 'lib'));
    expect(await driftFrom(start)).toEqual([SUBMODULES]);
  });

  it('is not drift when a folder empty at the start is set up, or is empty again', async () => {
    await addSubmodule();
    await git('submodule', 'deinit', '-q', '-f', 'lib');
    const start = await facts();
    await git('submodule', 'update', '-q', '--init');
    expect(await driftFrom(start)).toEqual([]);
    await git('submodule', 'deinit', '-q', '-f', 'lib');
    expect(await driftFrom(start)).toEqual([]);
  });

  it('is not drift for a submodule a commit brings in after the start, with its folder empty', async () => {
    const start = await facts();
    const lib = join(home, 'vendor-source');
    await newRepo(lib);
    await write('index.js', 'export const v = 1;\n', lib);
    await commitAll('vendor', lib);
    const id = (await gitIn(lib, 'rev-parse', 'HEAD')).trim();
    await git('update-index', '--add', '--cacheinfo', `160000,${id},vendor/lib`);
    await git('commit', '-q', '-m', 'add a vendored submodule');
    await mkdir(join(repo, 'vendor/lib'), { recursive: true });
    expect(JSON.parse((await makeGitReader({ cwd: repo }).checkoutState())[SUBMODULES] ?? '[]')).toEqual(['vendor/lib']);
    expect(await driftFrom(start)).toEqual([]);
  });
});

describe('start facts or names the decision cannot read', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('throws on facts it cannot read', async () => {
    const reader = makeGitReader({ cwd: repo });
    const now = await facts();
    await expect(checkoutDrift(reader, 'not json', now, BOTH)).rejects.toThrow();
    await expect(checkoutDrift(reader, JSON.stringify({ format: 2, repositories: [], submodules: [] }), now, BOTH)).rejects.toThrow();
    await expect(checkoutDrift(reader, now, '{}', BOTH)).rejects.toThrow();
  });

  it('returns a name it does not know as drift, and judges only the names it is given', async () => {
    await addSubmodule();
    const start = await facts();
    await empty(join(repo, 'lib'));
    expect(await driftFrom(start, ['.git/other'])).toEqual(['.git/other']);
    expect(await driftFrom(start, [SPARSE])).toEqual([]);
  });
});

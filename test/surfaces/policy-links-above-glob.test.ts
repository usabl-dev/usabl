/**
 * Links, case twins and undecodable names above or beside a guarded entry, through the CI policy
 * check and `usabl check --trusted-ref`. Each route changes what a guarded entry reads after the
 * merge, and each one passed the CI policy check with no approval:
 *
 * - A link above the literal part of a glob entry: git stores nothing below a link, and only a
 *   literal entry's path was looked up one part at a time.
 * - A link inside the folder a committed link above the entry points at: the link above was the
 *   same on both sides, and nothing below it was listed.
 * - A link or a folder named in another case: a checkout that ignores case opens it for the entry.
 * - Two names that are not valid UTF-8 and decode to the same text: the listing kept one of them.
 *
 * Real git in a temporary folder. The CI path is enforcePolicy with the real git reader and no
 * reviews; usabl check --trusted-ref runs the real CLI with the fake browser the Stop hook tests use.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Result, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { REPLACEMENT_CHARACTER } from '../../src/primitives/tree-names.js';
import { checkGuard, MAX_WALK_STEPS } from '../../src/trust/guard.js';
import { folderIgnoresCase } from '../support/case-insensitive-folder.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

// The Kelvin sign, which folds to k, and policy with a composed o acute.
const KELVIN = String.fromCodePoint(0x212a);
const COMPOSED = `p${String.fromCodePoint(0xf3)}licy`;

vi.mock('../../src/deps/build.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/deps/build.js')>();
  return {
    ...original,
    buildDeps: async (_config: UsablConfig, options: { cwd?: string } = {}): Promise<Deps> => {
      const cwd = options.cwd ?? process.cwd();
      return { ...makeFakeDeps(), git: makeGitReader({ cwd }), fs: makeFsGlob({ cwd }) };
    },
  };
});

const { main } = await import('../../src/cli.js');
const { enforcePolicy } = await import('../../src/surfaces/policy-enforce.js');

const posixOnly = process.platform === 'win32' ? it.skip : it;
// Two names that differ only in case are two files only where the file system keeps case.
const caseKeeping = process.platform === 'win32' || (await folderIgnoresCase(tmpdir())) ? it.skip : it;
// A name that is not valid UTF-8 can be made on Linux; macOS refuses it.
const linuxOnly = process.platform === 'linux' ? it : it.skip;

const baseConfig: UsablConfig = {
  appBaseUrl: 'http://127.0.0.1:5173',
  uiFileGlobs: ['src/**'],
  discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
  surfaces: [{ id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] }],
  guardedPaths: ['a/policy/*.json'],
};

const verified: Result = {
  schemaVersion: 'usabl.result.v1',
  verdict: 'verified',
  summary: 'verified',
  screens: [],
  coverage: { changedFiles: [], affected: [], unresolvedFiles: [], gaps: [], nothingToCheck: false },
  findings: [],
  receipt: null,
  dirtyGuardedPaths: [],
  exitCode: 0,
  accessibilityVerdict: 'verified',
  accessibilityExitCode: 0,
  paidDownCount: 0,
  floorHeadroom: [],
  floorUnconfirmed: [],
};

let repo = '';
let home = '';
let originalCwd = '';
const savedEnv: Record<string, string | undefined> = {};

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=usabl test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

async function write(path: string, text: string): Promise<void> {
  await mkdir(join(repo, path, '..'), { recursive: true });
  await writeFile(join(repo, path), text);
}

// A file whose name is given as raw bytes, for names that are not valid UTF-8.
async function writeRaw(folder: string, name: Buffer, text: string): Promise<void> {
  await mkdir(join(repo, folder), { recursive: true });
  await writeFile(Buffer.concat([Buffer.from(join(repo, folder) + '/'), name]), text);
}

/** main holds the config, a CODEOWNERS file and a screen; `before` adds to it. Then a branch. */
async function setUp(config: UsablConfig = baseConfig, before: () => Promise<void> = async () => {}): Promise<void> {
  git('init', '-q', '-b', 'main');
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify(config, null, 2) + '\n');
  await write('.github/CODEOWNERS', '* @owner\n');
  await write('src/App.tsx', 'export const App = 1;\n');
  await before();
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('switch', '-q', '-c', 'feature');
}

async function commitAll(message: string): Promise<void> {
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

// The CI policy check, as `usabl enforce policy` runs it: the head commit against the trusted ref,
// with no review on the pull request.
async function ciPolicy(approvedBy: readonly string[] = []): Promise<{ exitCode: number; message: string }> {
  const reader = makeGitReader({ cwd: repo });
  const headSha = git('rev-parse', 'HEAD').trim();
  const outcome = await enforcePolicy(verified, {
    trustedRef: 'origin/main',
    pr: { authorLogin: 'author', headSha },
    git: reader,
    listReviews: async () => approvedBy.map((userLogin) => ({ userLogin, state: 'APPROVED', commitId: headSha })),
    readPermission: async () => ({ permission: 'write' }),
  });
  return { exitCode: outcome.exitCode, message: outcome.message };
}

// The paths the CI policy check asks approval for, from its message.
function approvalPaths(message: string): string[] {
  const match = /approved this head for (.*)$/u.exec(message);
  return match === null ? [] : (match[1] ?? '').split(', ').sort();
}

// usabl check refuses a link to a folder that holds no file its walk hashes, before the guard
// runs: the not-covered gap that names the link inside the untrusted frame, no verdict, exit 4.
const UNBOUND_LINK_GAP = 'NOT verified - not covered: a link in this repository';
let written: string[] = [];

async function expectUnboundLinkGap(): Promise<void> {
  written = [];
  expect(await check()).toBe(4);
  const text = written.join('');
  expect(text).toContain(UNBOUND_LINK_GAP);
  const frameStart = text.indexOf('[BEGIN UNTRUSTED TEXT');
  expect(frameStart).toBeGreaterThan(0);
  expect(text.indexOf('link: a', frameStart)).toBeGreaterThan(frameStart);
}

async function check(): Promise<number> {
  return main(['check', '--trusted-ref', 'origin/main']);
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-links-glob-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-links-glob-')));
  process.chdir(repo);
  written = [];
  const capture = ((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture);
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe('a link above the literal part of a glob entry', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  posixOnly('needs approval when the pull request adds the link and the files it leads to', async () => {
    await setUp();
    await write('stuff/policy/p.json', '{"weaker":true}\n');
    await symlink('stuff', join(repo, 'a'));
    await commitAll('add a policy file through a link');
    expect(await readFile(join(repo, 'a/policy/p.json'), 'utf8')).toBe('{"weaker":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['a', 'stuff/policy/p.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval when the base holds the link and the pull request edits its target', async () => {
    await setUp(baseConfig, async () => {
      await write('stuff/policy/p.json', '{"strict":true}\n');
      await symlink('stuff', join(repo, 'a'));
    });
    await write('stuff/policy/p.json', '{"weaker":true}\n');
    await commitAll('weaken the policy through the link');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['a', 'stuff/policy/p.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval for a workflow folder added as a link', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['.github/workflows/*.yml'] });
    await write('ci/ci.yml', 'name: weaker\n');
    await symlink('../ci', join(repo, '.github/workflows'));
    await commitAll('add the workflows behind a link');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['.github/workflows', 'ci/ci.yml']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval for a requirements folder named as a glob, behind a link', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['design/reqs/**'] });
    await write('stuff/reqs/form.yaml', 'id: form\n');
    await symlink('stuff', join(repo, 'design'));
    await commitAll('add requirements through a link');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['design', 'stuff/reqs/form.yaml']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval when the link sits below the first part of the literal part', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['x/y/policy/*.json'] }, async () => {
      await write('x/readme.md', 'x\n');
    });
    await write('stuff/policy/p.json', '{"weaker":true}\n');
    await symlink('../stuff', join(repo, 'x/y'));
    await commitAll('link in the middle');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['stuff/policy/p.json', 'x/y']);
    expect(await check()).toBe(2);
  });
});

describe('a link inside the folder a committed link above the entry points at', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  posixOnly('needs approval when a linked file in the target changes, for a literal entry', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await write('other/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'stuff/policy'), { recursive: true });
      await symlink('../../other/p.json', join(repo, 'stuff/policy/p.json'));
      await symlink('stuff', join(repo, 'a'));
    });
    await write('other/p.json', '{"weaker":true}\n');
    await commitAll('weaken the policy the entry resolves to');
    expect(await readFile(join(repo, 'a/policy/p.json'), 'utf8')).toBe('{"weaker":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['stuff/policy/p.json']);
    // stuff holds no file the walk hashes, so usabl check stops with no verdict before the guard.
    await expectUnboundLinkGap();
  });

  posixOnly('needs approval in usabl check too when the target also holds a real file', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await write('other/p.json', '{"strict":true}\n');
      await write('stuff/readme.md', 'notes\n');
      await mkdir(join(repo, 'stuff/policy'), { recursive: true });
      await symlink('../../other/p.json', join(repo, 'stuff/policy/p.json'));
      await symlink('stuff', join(repo, 'a'));
    });
    await write('other/p.json', '{"weaker":true}\n');
    await commitAll('weaken the policy the entry resolves to');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['stuff/policy/p.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval when a linked file in the target changes, for a glob entry', async () => {
    await setUp(baseConfig, async () => {
      await write('other/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'stuff/policy'), { recursive: true });
      await symlink('../../other/p.json', join(repo, 'stuff/policy/p.json'));
      await symlink('stuff', join(repo, 'a'));
    });
    await write('other/p.json', '{"weaker":true}\n');
    await commitAll('weaken the policy the entry resolves to');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['stuff/policy/p.json']);
    await expectUnboundLinkGap();
  });

  posixOnly('needs approval when the entry is a link in the target to another folder', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await write('other/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'stuff'), { recursive: true });
      await symlink('../other', join(repo, 'stuff/policy'));
      await symlink('stuff', join(repo, 'a'));
    });
    await write('other/p.json', '{"weaker":true}\n');
    await write('other/new.json', '{"added":true}\n');
    await commitAll('weaken the policy the entry resolves to');
    expect(await readFile(join(repo, 'a/policy/new.json'), 'utf8')).toBe('{"added":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['other/new.json', 'other/p.json', 'stuff/policy']);
    await expectUnboundLinkGap();
  });

  posixOnly('reports a link in the target that leads outside the repository on every pull request', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await mkdir(join(repo, 'stuff'), { recursive: true });
      await symlink('/tmp', join(repo, 'stuff/policy'));
      await symlink('stuff', join(repo, 'a'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['stuff/policy']);
  });

  posixOnly('reports a link loop in the target on every pull request', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await mkdir(join(repo, 'stuff'), { recursive: true });
      await symlink('../a/policy', join(repo, 'stuff/policy'));
      await symlink('stuff', join(repo, 'a'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    // The walk follows a, then stuff/policy, and so on, until the ninth link, a, passes the
    // bound. stuff/policy does not resolve on its own either.
    expect(approvalPaths(ci.message)).toEqual(['a', 'stuff/policy']);
  });

  posixOnly('reports a chain of links past the bound on every pull request', async () => {
    // a and seven more links resolve to stuff: eight links. The ninth, stuff/policy, is past
    // the bound, though it resolves inside the repository.
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await write('other/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'stuff'), { recursive: true });
      await symlink('../other', join(repo, 'stuff/policy'));
      await symlink('l1', join(repo, 'a'));
      for (let i = 1; i < 7; i += 1) {
        await symlink(`l${String(i + 1)}`, join(repo, `l${String(i)}`));
      }
      await symlink('stuff', join(repo, 'l7'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    expect(await readFile(join(repo, 'a/policy/p.json'), 'utf8')).toBe('{"strict":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['stuff/policy']);
  });
});

// Each link sends the walk back to the root, so a few long links can make it look up a great many
// parts. Past MAX_WALK_STEPS lookups for one entry at one ref, the walk stops and reports the
// entry itself, so it needs approval.
describe('a chain of links longer than the walk follows', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // Seven links: e, then one in each of six folders 40 parts deep, the last leading to the folder
  // that holds the policy. That is within the link bound, but about 280 parts to look up, more than
  // MAX_WALK_STEPS (128).
  const chain = Array.from({ length: 40 }, (_, i) => `d${String(i)}`).join('/');
  async function deepChain(): Promise<void> {
    // Each folder holds a plain file, so usabl check can bind what a link to it serves.
    for (let l = 1; l <= 7; l += 1) {
      await write(`t${String(l)}/${chain}/readme.md`, 'r\n');
    }
    for (let l = 1; l < 7; l += 1) {
      await symlink(`${'../'.repeat(41)}t${String(l + 1)}/${chain}`, join(repo, `t${String(l)}`, chain, 'next'));
    }
    await write(`t7/${chain}/policy/p.json`, '{"strict":true}\n');
    await symlink(`t1/${chain}/${Array.from({ length: 6 }, () => 'next').join('/')}`, join(repo, 'e'));
  }

  posixOnly('reports the entry on every pull request, with a notice that says why', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['e/policy/*.json'] }, deepChain);
    expect(await readFile(join(repo, 'e/policy/p.json'), 'utf8')).toBe('{"strict":true}\n');
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    // The link e is within MAX_GUARDED_LINKS, but following it takes more than 128 lookups too.
    expect(MAX_WALK_STEPS).toBe(128);
    expect(ci.message).toContain('approved this head for e, e/policy.');
    expect(ci.message).toContain('usabl stopped looking up the guardedPaths entry "e/policy/*.json" after 128 lookups');
  });

  posixOnly('reports a guarded link that takes more lookups to follow, in CI and locally', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await deepChain();
      await mkdir(join(repo, 'policy'), { recursive: true });
      await symlink(`../e/policy/p.json`, join(repo, 'policy/p.json'));
    });
    expect(await readFile(join(repo, 'policy/p.json'), 'utf8')).toBe('{"strict":true}\n');
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policy/p.json']);
    expect(await check()).toBe(2);
  });

  // Locally, a link above an entry is reported on every check without being followed, so a long
  // chain costs the local guard no lookups at a ref.
  posixOnly('reports a link above an entry locally without following its chain', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['e/policy/*.json'] }, deepChain);
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    const reader = makeGitReader({ cwd: repo });
    let listings = 0;
    const counting = {
      ...reader,
      listEntries: (...args: Parameters<typeof reader.listEntries>) => {
        listings += 1;
        return reader.listEntries(...args);
      },
    };
    const deps: Deps = { ...makeFakeDeps(), git: counting, fs: makeFsGlob({ cwd: repo }) };
    await expect(checkGuard(deps, 'origin/main')).resolves.toEqual(['e']);
    expect(listings).toBeLessThan(10);
  });

  posixOnly('still follows a shorter chain to the end', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['e/policy/*.json'] }, async () => {
      await mkdir(join(repo, 't1/d0/d1'), { recursive: true });
      await symlink('../../../t2', join(repo, 't1/d0/d1/next'));
      await write('t2/policy/p.json', '{"strict":true}\n');
      await symlink('t1/d0/d1/next', join(repo, 'e'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
  });
});

// The file system follows a link before it reads the `..` after it, so `stuff/..` is the folder
// above where `stuff` leads, not the root. A `..` after a name taken from a link's text cannot be
// joined as text, so such a link is reported on every pull request.
describe('a `..` after a name in a link text', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  // The base holds `a -> stuff/../evil` with `stuff` a real folder. The pull request turns `stuff`
  // into a link, so `a` now leads to deep/evil.
  async function baseWithDotsAfterAName(): Promise<void> {
    await write('stuff/readme.md', 'r\n');
    await write('evil/policy/p.json', '{"strict":true}\n');
    await symlink('stuff/../evil', join(repo, 'a'));
  }

  async function turnStuffIntoALink(): Promise<void> {
    await rm(join(repo, 'stuff'), { recursive: true });
    await write('deep/inner/readme.md', 'r\n');
    await symlink('deep/inner', join(repo, 'stuff'));
    await write('deep/evil/policy/p.json', '{"weaker":true}\n');
    await commitAll('turn stuff into a link');
  }

  posixOnly('needs approval for a link above a glob entry whose text has `..` after a name', async () => {
    await setUp(baseConfig, baseWithDotsAfterAName);
    await turnStuffIntoALink();
    expect(await readFile(join(repo, 'a/policy/p.json'), 'utf8')).toBe('{"weaker":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['a']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval for the same link above a literal entry', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, baseWithDotsAfterAName);
    await turnStuffIntoALink();
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['a']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval for a guarded link whose text has `..` after a name', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await write('stuff/readme.md', 'r\n');
      await write('evil/p.json', '{"strict":true}\n');
      await write('deep/evil/p.json', '{"strict":true}\n');
      await write('deep/inner/readme.md', 'r\n');
      await mkdir(join(repo, 'policy'), { recursive: true });
      await symlink('../stuff/../evil/p.json', join(repo, 'policy/p.json'));
    });
    await rm(join(repo, 'stuff'), { recursive: true });
    await symlink('deep/inner', join(repo, 'stuff'));
    await write('deep/evil/p.json', '{"weaker":true}\n');
    await commitAll('weaken the file the guarded link now leads to');
    expect(await readFile(join(repo, 'policy/p.json'), 'utf8')).toBe('{"weaker":true}\n');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policy/p.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs no approval for an unchanged guarded link whose `..` only climbs its own folder', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await write('shared/policy/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'policy'), { recursive: true });
      await symlink('../shared/policy/p.json', join(repo, 'policy/p.json'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
    expect(await check()).toBe(0);
  });

  posixOnly('needs approval for an edit behind a guarded link whose `..` only climbs its own folder', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await write('shared/policy/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'policy'), { recursive: true });
      await symlink('../shared/policy/p.json', join(repo, 'policy/p.json'));
    });
    await write('shared/policy/p.json', '{"weaker":true}\n');
    await commitAll('weaken the shared policy');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policy/p.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs no CI approval for an unchanged link above an entry whose `..` only climbs its own folder', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['cfg/policy/*.json'] }, async () => {
      await write('shared/policy/p.json', '{"strict":true}\n');
      await write('cfg/readme.md', 'r\n');
      await symlink('../shared/policy', join(repo, 'cfg/policy'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
  });

  posixOnly('needs approval for an edit behind a link above an entry whose `..` only climbs its own folder', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['cfg/policy/*.json'] }, async () => {
      await write('shared/policy/p.json', '{"strict":true}\n');
      await write('cfg/readme.md', 'r\n');
      await symlink('../shared/policy', join(repo, 'cfg/policy'));
    });
    await write('shared/policy/p.json', '{"weaker":true}\n');
    await commitAll('weaken the shared policy');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    // The link resolves to a folder whose tree changed, so it is reported with the file.
    expect(approvalPaths(ci.message)).toEqual(['cfg/policy', 'shared/policy/p.json']);
  });
});

describe('a name in another case for a part of the entry', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  caseKeeping('needs approval for a link named A above the entry a/policy', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] });
    await write('stuff/policy/p.json', '{"weaker":true}\n');
    await symlink('stuff', join(repo, 'A'));
    await commitAll('add a link in another case');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['A', 'stuff/policy/p.json']);
    expect(await check()).toBe(2);
  });

  caseKeeping('needs approval for a real folder named in another case', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] });
    await write('A/Policy/p.json', '{"weaker":true}\n');
    await commitAll('add a folder in another case');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['A/Policy/p.json']);
    expect(await check()).toBe(2);
  });

  caseKeeping('needs approval for a folder in another case under a glob entry', async () => {
    await setUp(baseConfig, async () => {
      await write('a/policy/p.json', '{"strict":true}\n');
    });
    await write('a/POLICY/q.json', '{"weaker":true}\n');
    await commitAll('add a folder in another case');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['a/POLICY/q.json']);
    expect(await check()).toBe(2);
  });

  caseKeeping('needs approval for a name that folds to the entry only by Unicode rules', async () => {
    // The Kelvin sign folds to k, as a checkout that ignores case reads it.
    await setUp({ ...baseConfig, guardedPaths: ['k/policy'] });
    await write(`${KELVIN}/policy/p.json`, '{"weaker":true}\n');
    await commitAll('add a folder named with the Kelvin sign');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual([`${KELVIN}/policy/p.json`]);
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval for a folder whose name is the decomposed form of the entry', async () => {
    const composed = COMPOSED;
    const decomposed = composed.normalize('NFD');
    await setUp({ ...baseConfig, guardedPaths: [composed] });
    await write(`${decomposed}/p.json`, '{"weaker":true}\n');
    await commitAll('add a folder in the decomposed form');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual([`${decomposed}/p.json`]);
    expect(await check()).toBe(2);
  });
});

describe('names that are not valid UTF-8', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  linuxOnly('needs approval for a second name that decodes to the same text as the first', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await writeRaw('policy', Buffer.from('p\xff.json', 'latin1'), '{"strict":true}\n');
    });
    await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"weaker":true}\n');
    await commitAll('add a second policy file');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    // The name is printed with the byte escaped, never decoded to U+FFFD.
    expect(approvalPaths(ci.message)).toEqual(['policy/p\\xfe.json']);
    expect(ci.message).not.toContain(REPLACEMENT_CHARACTER);
    expect(await check()).toBe(2);
  });

  linuxOnly('names a byte name and a real name that holds the same text as two paths', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"strict":true}\n');
      await write('policy/p\\xfe.json', '{"strict":true}\n');
    });
    await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"weaker":true}\n');
    await write('policy/p\\xfe.json', '{"weaker":true}\n');
    await commitAll('weaken both policy files');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    // The backslash in the real name is escaped, so the two names print apart.
    expect(approvalPaths(ci.message)).toEqual(['policy/p\\x5cxfe.json', 'policy/p\\xfe.json']);
  });

  // The CI policy check matches CODEOWNERS rules against the printed name, where a backslash or a
  // bad byte is an escape of four characters. A rule with a wildcard may match the real name and
  // not the printed one, so for such a name it cannot tell which rule matches last, and it stops.
  linuxOnly('cannot tell whether a ? rule matches a name with a byte that is not valid UTF-8', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await write('.github/CODEOWNERS', '* @owner\n/policy/p?.json @security\n');
      await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"strict":true}\n');
    });
    await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"weaker":true}\n');
    await commitAll('weaken the policy file');
    const ci = await ciPolicy(['owner']);
    expect(ci.exitCode).toBe(2);
    expect(ci.message).toContain('usabl cannot tell which CODEOWNERS rule matches policy/p\\xfe.json last');
  });

  posixOnly('cannot tell whether a ? rule matches a name with a backslash', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await write('.github/CODEOWNERS', '* @owner\n/policy/a?b.json @security\n');
      await write('policy/a\\b.json', '{"strict":true}\n');
    });
    await write('policy/a\\b.json', '{"weaker":true}\n');
    await commitAll('weaken the policy file');
    const ci = await ciPolicy(['owner']);
    expect(ci.exitCode).toBe(2);
    expect(ci.message).toContain('usabl cannot tell which CODEOWNERS rule matches policy/a\\x5cb.json last');
  });

  linuxOnly('routes such a name to the owner of a rule that holds its folder', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await write('.github/CODEOWNERS', '* @owner\n/policy/ @security\n');
      await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"strict":true}\n');
    });
    await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"weaker":true}\n');
    await commitAll('weaken the policy file');
    expect((await ciPolicy(['owner'])).exitCode).toBe(2);
    await expect(ciPolicy(['security'])).resolves.toEqual({ exitCode: 0, message: 'policy owner approved current head' });
  });

  linuxOnly('routes such a name past a wildcard rule that cannot match its folder', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await write('.github/CODEOWNERS', '/policy/ @security\n/docs/*.md @writer\n');
      await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"strict":true}\n');
    });
    await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"weaker":true}\n');
    await commitAll('weaken the policy file');
    await expect(ciPolicy(['security'])).resolves.toEqual({ exitCode: 0, message: 'policy owner approved current head' });
  });

  linuxOnly('routes such a name to a * rule that matches it however the byte is read', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await write('.github/CODEOWNERS', '* @owner\n/policy/*.json @security\n');
      await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"strict":true}\n');
    });
    await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"weaker":true}\n');
    await commitAll('weaken the policy file');
    expect((await ciPolicy(['owner'])).exitCode).toBe(2);
    await expect(ciPolicy(['security'])).resolves.toEqual({ exitCode: 0, message: 'policy owner approved current head' });
  });

  linuxOnly('routes a plain name under a ? rule as before', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await write('.github/CODEOWNERS', '* @owner\n/policy/p?.json @security\n');
      await write('policy/q.json', '{"strict":true}\n');
    });
    await write('policy/q.json', '{"weaker":true}\n');
    await commitAll('weaken the policy file');
    await expect(ciPolicy(['owner'])).resolves.toEqual({ exitCode: 0, message: 'policy owner approved current head' });
  });

  linuxOnly('needs no approval when such a name is unchanged', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy'] }, async () => {
      await writeRaw('policy', Buffer.from('p\xff.json', 'latin1'), '{"strict":true}\n');
      await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"strict":true}\n');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
    expect(await check()).toBe(0);
  });
});

describe('an honest pull request', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it('needs no approval when no link is involved', async () => {
    await setUp(baseConfig, async () => {
      await write('a/policy/p.json', '{"strict":true}\n');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
    expect(await check()).toBe(0);
  });

  // The local guard reports a link above an entry on every check, as for a literal entry.
  posixOnly('needs no CI approval when a committed link above a glob entry is unchanged', async () => {
    await setUp(baseConfig, async () => {
      await write('stuff/policy/p.json', '{"strict":true}\n');
      await symlink('stuff', join(repo, 'a'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
    expect(await check()).toBe(2);
  });

  posixOnly('needs no approval when a committed link inside the target is unchanged', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await write('other/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'stuff/policy'), { recursive: true });
      await symlink('../../other/p.json', join(repo, 'stuff/policy/p.json'));
      await symlink('stuff', join(repo, 'a'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
  });

  posixOnly('needs no approval when a link inside a real guarded folder is unchanged', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await write('other/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'a/policy'), { recursive: true });
      await symlink('../../other/p.json', join(repo, 'a/policy/p.json'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
    expect(await check()).toBe(0);
  });

  // A repository that holds a and A on purpose: both are guarded, in CI and locally. An edit
  // under either needs approval. The local guard compares each file in the twin with the trusted
  // ref at its own path, so an unchanged twin is no change.
  caseKeeping('needs no CI approval when folders that differ only in case are unchanged', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await write('a/policy/p.json', '{"strict":true}\n');
      await write('A/policy/q.json', '{"strict":true}\n');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
    expect(await check()).toBe(0);
  });

  caseKeeping('needs approval for an edit in the folder that differs only in case', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await write('a/policy/p.json', '{"strict":true}\n');
      await write('A/policy/q.json', '{"strict":true}\n');
    });
    await write('A/policy/q.json', '{"weaker":true}\n');
    await commitAll('weaken the twin');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['A/policy/q.json']);
  });

  // An entry whose case or accent form differs from its folder's guards that folder. Each file
  // there is compared with what the trusted ref holds at that exact path, so an unchanged one is
  // no change, locally as in CI.
  caseKeeping('needs no approval for an entry whose case differs from its folder', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['Policy/*.json'] }, async () => {
      await write('policy/p.json', '{"strict":true}\n');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
    expect(await check()).toBe(0);
  });

  caseKeeping('needs approval for an edit in a folder whose case differs from the entry', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['Policy/*.json'] }, async () => {
      await write('policy/p.json', '{"strict":true}\n');
    });
    await write('policy/p.json', '{"weaker":true}\n');
    await commitAll('weaken the policy');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policy/p.json']);
    expect(await check()).toBe(2);
  });

  posixOnly('needs no approval for an entry in NFC over a folder in NFD', async () => {
    await setUp({ ...baseConfig, guardedPaths: [`${COMPOSED}/*.json`] }, async () => {
      await write(`${COMPOSED.normalize('NFD')}/p.json`, '{"strict":true}\n');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
    expect(await check()).toBe(0);
  });

  posixOnly('needs approval for an edit in a folder in NFD under an entry in NFC', async () => {
    const decomposed = COMPOSED.normalize('NFD');
    await setUp({ ...baseConfig, guardedPaths: [`${COMPOSED}/*.json`] }, async () => {
      await write(`${decomposed}/p.json`, '{"strict":true}\n');
    });
    await write(`${decomposed}/p.json`, '{"weaker":true}\n');
    await commitAll('weaken the policy');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual([`${decomposed}/p.json`]);
    expect(await check()).toBe(2);
  });

  // A file the trusted ref holds in such a folder and the working tree lacks is compared too, so a
  // deletion there needs approval locally as in CI.
  caseKeeping('needs approval for a deletion in a folder whose case differs from the entry', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['Policy/*.json'] }, async () => {
      await write('policy/p.json', '{"strict":true}\n');
      await write('policy/q.json', '{"strict":true}\n');
    });
    git('rm', '-q', 'policy/q.json');
    await commitAll('delete a policy file');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policy/q.json']);
    expect(await check()).toBe(2);
  });

  caseKeeping('needs approval for an uncommitted deletion in a folder whose case differs from a literal entry', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['Policy'] }, async () => {
      await write('policy/p.json', '{"strict":true}\n');
      await write('policy/q.json', '{"strict":true}\n');
    });
    await rm(join(repo, 'policy/q.json'));
    expect(await check()).toBe(2);
  });

  caseKeeping('needs approval for a deletion in the folder that differs only in case from a second folder', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await write('a/policy/p.json', '{"strict":true}\n');
      await write('A/policy/r.json', '{"strict":true}\n');
    });
    git('rm', '-q', 'A/policy/r.json');
    await commitAll('delete the twin file');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['A/policy/r.json']);
    expect(await check()).toBe(2);
  });

  caseKeeping('needs approval when the folder that differs only in case is removed from the working tree', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['a/policy'] }, async () => {
      await write('a/policy/p.json', '{"strict":true}\n');
      await write('A/policy/r.json', '{"strict":true}\n');
    });
    await rm(join(repo, 'A'), { recursive: true });
    expect(await check()).toBe(2);
  });

  posixOnly('needs approval for a deletion in a folder in NFD under an entry in NFC', async () => {
    const decomposed = COMPOSED.normalize('NFD');
    await setUp({ ...baseConfig, guardedPaths: [`${COMPOSED}/*.json`] }, async () => {
      await write(`${decomposed}/p.json`, '{"strict":true}\n');
      await write(`${decomposed}/q.json`, '{"strict":true}\n');
    });
    git('rm', '-q', `${decomposed}/q.json`);
    await commitAll('delete a policy file');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual([`${decomposed}/q.json`]);
    expect(await check()).toBe(2);
  });

  // A link inside such a folder is in the folded listing at each ref, so it is compared as any
  // guarded link is: by its text and by what it resolves to.
  caseKeeping('needs no approval for an unchanged link inside a folder whose case differs from the entry', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['Policy'] }, async () => {
      await write('shared/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'policy'), { recursive: true });
      await symlink('../shared/p.json', join(repo, 'policy/p.json'));
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
    expect(await check()).toBe(0);
  });

  caseKeeping('needs approval for an edit behind a link inside a folder whose case differs from the entry', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['Policy'] }, async () => {
      await write('shared/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'policy'), { recursive: true });
      await symlink('../shared/p.json', join(repo, 'policy/p.json'));
    });
    await write('shared/p.json', '{"weaker":true}\n');
    await commitAll('weaken the shared policy');
    const ci = await ciPolicy();
    expect(ci.exitCode).toBe(2);
    expect(approvalPaths(ci.message)).toEqual(['policy/p.json']);
    expect(await check()).toBe(2);
  });

  it('needs no approval for plain ASCII names', async () => {
    await setUp({ ...baseConfig, guardedPaths: ['policy', 'rules/*.json'] }, async () => {
      await write('policy/p.json', '{"strict":true}\n');
      await write('rules/r.json', '{"strict":true}\n');
    });
    await write('src/App.tsx', 'export const App = 2;\n');
    await commitAll('change the screen');
    await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
    expect(await check()).toBe(0);
  });

  for (const form of ['NFC', 'NFD'] as const) {
    it(`needs no approval for an entry and a folder both in ${form}`, async () => {
      const name = COMPOSED.normalize(form);
      await setUp({ ...baseConfig, guardedPaths: [name] }, async () => {
        await write(`${name}/p.json`, '{"strict":true}\n');
      });
      await write('src/App.tsx', 'export const App = 2;\n');
      await commitAll('change the screen');
      await expect(ciPolicy()).resolves.toEqual({ exitCode: 0, message: 'no policy change' });
      expect(await check()).toBe(0);
    });
  }
});

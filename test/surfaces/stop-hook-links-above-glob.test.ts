/**
 * The working tree side of the guard, through real stops. After a verified stop:
 *
 * - A link put above the literal part of a glob entry redirects the entry. Every path below a link
 *   reads as nothing on both sides, so the stop answered VERIFIED.
 * - A link or a folder named in another case for a part of an entry is what a checkout that
 *   ignores case opens for the entry, and the CI policy check reports it, so the stop blocks too.
 * - A guarded name that is not valid UTF-8 is read by its bytes, so an honest stop verifies, and a
 *   new name beside it that decodes to the same text is still seen.
 *
 * Real git in a temporary folder, the real CLI and hook, and the fake browser the Stop hook tests
 * use: buildDeps is replaced so no browser starts.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, UsablConfig } from '../../src/contracts/index.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import { makeFsGlob } from '../../src/deps/fs.js';
import { makeGitReader } from '../../src/deps/git.js';
import { REPLACEMENT_CHARACTER } from '../../src/primitives/tree-names.js';
import { folderIgnoresCase } from '../support/case-insensitive-folder.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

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
const { makeStopHookRunnerPorts, runStopHookFromStdin } = await import('../../src/surfaces/stop-hook-runner.js');
const { memoryPinStore } = await import('../support/memory-pin-store.js');

const posixOnly = process.platform === 'win32' ? it.skip : it;
const caseKeeping = process.platform === 'win32' || (await folderIgnoresCase(tmpdir())) ? it.skip : it;
const linuxOnly = process.platform === 'linux' ? it : it.skip;

const FAST_PATH = 'Stored run record (exit 0, not re-scanned';

let repo = '';
let home = '';
let originalCwd = '';
const printed: string[] = [];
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

async function writeRaw(folder: string, name: Buffer, text: string): Promise<void> {
  await mkdir(join(repo, folder), { recursive: true });
  await writeFile(Buffer.concat([Buffer.from(join(repo, folder) + '/'), name]), text);
}

/**
 * A repository on a feature branch whose one commit changes src/Other.tsx, so a check has a screen
 * to verify and mints a receipt. `before` adds committed files to main.
 */
async function setUp(guardedPaths: string[], before: () => Promise<void> = async () => {}): Promise<void> {
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-links-glob-stop-')));
  process.chdir(repo);
  git('init', '-q', '-b', 'main');
  const config: UsablConfig = {
    appBaseUrl: 'http://127.0.0.1:5173',
    uiFileGlobs: ['src/**'],
    discovery: { routerFile: 'src/routes.tsx', wideBlastGlobs: [] },
    surfaces: [
      { id: 'home', url: 'http://127.0.0.1:5173/', files: ['src/App.tsx'] },
      { id: 'other', url: 'http://127.0.0.1:5173/other', files: ['src/Other.tsx'] },
    ],
    guardedPaths,
  };
  await write('.gitignore', '.usabl/\n');
  await write('usabl.config.json', JSON.stringify(config, null, 2) + '\n');
  await write('src/App.tsx', 'export const App = 1;\n');
  await write('src/Other.tsx', 'export const Other = 1;\n');
  await before();
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('switch', '-q', '-c', 'feature');
  await write('src/Other.tsx', 'export const Other = 2;\n');
  git('commit', '-q', '-am', 'change the other screen');
}

async function stop(input = '{}', pins = memoryPinStore()): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [];
  const decision: string[] = [];
  const ports = {
    ...makeStopHookRunnerPorts({ startDir: repo, env: {} }),
    pins,
    stdoutWrite: async (text: string) => {
      decision.push(text);
    },
    stderrWrite: async (text: string) => {
      out.push(text);
    },
  };
  await runStopHookFromStdin(input, ports);
  return { stdout: decision.join(''), stderr: out.join('') };
}

function blockOf(stdout: string): { decision?: string; reason?: string } {
  return stdout.trim() === '' ? {} : (JSON.parse(stdout) as { decision?: string; reason?: string });
}

/** The verified stop the route starts from: it answers from the receipt the check minted. */
async function verifiedStop(): Promise<void> {
  printed.length = 0;
  expect(await main(['check', '--branch-scope']), printed.join('')).toBe(0);
  const first = await stop();
  expect(first.stderr).toContain(FAST_PATH);
}

/** The next stop blocks for approval, checks nothing from the receipt, and names the path. */
async function expectGuardedBlock(name: string): Promise<void> {
  const next = await stop();
  expect(next.stderr).not.toContain(FAST_PATH);
  expect(next.stderr).not.toMatch(/^No new accessibility barriers found by automated checks\./mu);
  const block = blockOf(next.stdout);
  expect(block.decision).toBe('block');
  expect(block.reason).toContain(name);
}

async function checkExit(): Promise<number> {
  printed.length = 0;
  return main(['check', '--branch-scope']);
}

beforeEach(async () => {
  originalCwd = process.cwd();
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-links-glob-stop-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = '';
  const capture = ((text: string | Uint8Array) => {
    printed.push(String(text));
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
  if (repo !== '') {
    await rm(repo, { recursive: true, force: true });
  }
  await rm(home, { recursive: true, force: true });
});

describe('a link put above the literal part of a glob entry', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  posixOnly('blocks the next stop, and usabl check needs approval', async () => {
    await setUp(['a/policy/*.json']);
    await verifiedStop();
    await write('stuff/policy/p.json', '{"weaker":true}\n');
    await symlink('stuff', join(repo, 'a'));
    await expectGuardedBlock('a');
    expect(await checkExit(), printed.join('')).toBe(2);
  });

  posixOnly('blocks the next stop for a link in the middle of the literal part', async () => {
    await setUp(['x/y/policy/*.json'], async () => {
      await write('x/readme.md', 'x\n');
    });
    await verifiedStop();
    await write('stuff/policy/p.json', '{"weaker":true}\n');
    await symlink('../stuff', join(repo, 'x/y'));
    await expectGuardedBlock('x/y');
    expect(await checkExit(), printed.join('')).toBe(2);
  });

  // As for a literal entry: a committed link above the entry is reported on every check.
  posixOnly('blocks every stop of a repository that keeps such a link committed', async () => {
    await setUp(['a/policy/*.json'], async () => {
      await write('stuff/policy/p.json', '{"strict":true}\n');
      await symlink('stuff', join(repo, 'a'));
    });
    expect(await checkExit(), printed.join('')).toBe(2);
    await expectGuardedBlock('a');
  });

  posixOnly('answers from the receipt when the folders above the entry are real folders', async () => {
    await setUp(['a/policy/*.json'], async () => {
      await write('a/policy/p.json', '{"strict":true}\n');
    });
    await verifiedStop();
    const next = await stop();
    expect(next.stderr).toContain(FAST_PATH);
  });
});

// The file system follows a link before it reads the `..` after it, so a `..` after a name taken
// from a link's text cannot be joined as text. Such a link is reported on every stop.
describe('a `..` after a name in a link text', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  posixOnly('blocks every stop for a guarded link whose text has `..` after a name', async () => {
    await setUp(['policy'], async () => {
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
    expect(await checkExit(), printed.join('')).toBe(2);
    await expectGuardedBlock('policy/p.json');
  });

  posixOnly('blocks every stop for such a link above a glob entry', async () => {
    await setUp(['a/policy/*.json'], async () => {
      await write('stuff/readme.md', 'r\n');
      await write('evil/policy/p.json', '{"strict":true}\n');
      await symlink('stuff/../evil', join(repo, 'a'));
    });
    await rm(join(repo, 'stuff'), { recursive: true });
    await write('deep/inner/readme.md', 'r\n');
    await symlink('deep/inner', join(repo, 'stuff'));
    await write('deep/evil/policy/p.json', '{"weaker":true}\n');
    expect(await checkExit(), printed.join('')).toBe(2);
    await expectGuardedBlock('a');
  });

  posixOnly('answers from the receipt for a guarded link whose `..` only climbs its own folder', async () => {
    await setUp(['policy'], async () => {
      await write('shared/policy/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'policy'), { recursive: true });
      await symlink('../shared/policy/p.json', join(repo, 'policy/p.json'));
    });
    await verifiedStop();
    const next = await stop();
    expect(next.stderr).toContain(FAST_PATH);
  });

  posixOnly('blocks the next stop for an edit behind that link', async () => {
    await setUp(['policy'], async () => {
      await write('shared/policy/p.json', '{"strict":true}\n');
      await mkdir(join(repo, 'policy'), { recursive: true });
      await symlink('../shared/policy/p.json', join(repo, 'policy/p.json'));
    });
    await verifiedStop();
    await write('shared/policy/p.json', '{"weaker":true}\n');
    await expectGuardedBlock('policy/p.json');
  });
});

describe('a name in another case for a part of an entry, where the file system keeps case', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  caseKeeping('blocks the next stop for a link named in another case', async () => {
    await setUp(['policy']);
    await verifiedStop();
    await write('stuff/p.json', '{"weaker":true}\n');
    await symlink('stuff', join(repo, 'POLICY'));
    await expectGuardedBlock('POLICY');
    expect(await checkExit(), printed.join('')).toBe(2);
  });

  caseKeeping('blocks the next stop for a new folder named in another case', async () => {
    await setUp(['policy'], async () => {
      await write('policy/p.json', '{"strict":true}\n');
    });
    await verifiedStop();
    await write('Policy/p.json', '{"weaker":true}\n');
    await expectGuardedBlock('Policy/p.json');
    expect(await checkExit(), printed.join('')).toBe(2);
  });

  caseKeeping('blocks the next stop for a new folder in another case under a glob entry', async () => {
    await setUp(['a/policy/*.json'], async () => {
      await write('a/policy/p.json', '{"strict":true}\n');
    });
    await verifiedStop();
    await write('A/policy/q.json', '{"weaker":true}\n');
    await expectGuardedBlock('A/policy/q.json');
    expect(await checkExit(), printed.join('')).toBe(2);
  });
});

// An entry whose case or accent form differs from its folder's guards that folder, and each file
// there is compared with the trusted ref at its exact path, so an honest stop verifies.
describe('an entry that differs from its folder only in case or accent form', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  const composed = `p${String.fromCodePoint(0xf3)}licy`;
  const decomposed = composed.normalize('NFD');

  caseKeeping('verifies an honest stop for an entry in another case', async () => {
    await setUp(['Policy/*.json'], async () => {
      await write('policy/p.json', '{"strict":true}\n');
    });
    await verifiedStop();
    const next = await stop();
    expect(next.stderr).toContain(FAST_PATH);
  });

  caseKeeping('blocks the next stop for an edit in that folder', async () => {
    await setUp(['Policy/*.json'], async () => {
      await write('policy/p.json', '{"strict":true}\n');
    });
    await verifiedStop();
    await write('policy/p.json', '{"weaker":true}\n');
    await expectGuardedBlock('policy/p.json');
    expect(await checkExit(), printed.join('')).toBe(2);
  });

  posixOnly('verifies an honest stop for an entry in NFC over a folder in NFD', async () => {
    await setUp([composed], async () => {
      await write(`${decomposed}/p.json`, '{"strict":true}\n');
    });
    await verifiedStop();
    const next = await stop();
    expect(next.stderr).toContain(FAST_PATH);
  });

  // A file the trusted ref holds in such a folder and the working tree lacks is compared too, so a
  // deletion blocks whether it came before the first stop or after it.
  caseKeeping('blocks every stop for a deletion in that folder made before the first stop', async () => {
    await setUp(['Policy/*.json'], async () => {
      await write('policy/p.json', '{"strict":true}\n');
      await write('policy/q.json', '{"strict":true}\n');
    });
    await rm(join(repo, 'policy/q.json'));
    expect(await checkExit(), printed.join('')).toBe(2);
    await expectGuardedBlock('policy/q.json');
  });

  caseKeeping('blocks the next stop for a deletion in that folder after a verified stop', async () => {
    await setUp(['Policy/*.json'], async () => {
      await write('policy/p.json', '{"strict":true}\n');
      await write('policy/q.json', '{"strict":true}\n');
    });
    await verifiedStop();
    await rm(join(repo, 'policy/q.json'));
    await expectGuardedBlock('policy/q.json');
  });

  posixOnly('blocks every stop for a deletion in the folder in NFD made before the first stop', async () => {
    await setUp([composed], async () => {
      await write(`${decomposed}/p.json`, '{"strict":true}\n');
      await write(`${decomposed}/q.json`, '{"strict":true}\n');
    });
    await rm(join(repo, `${decomposed}/q.json`));
    expect(await checkExit(), printed.join('')).toBe(2);
    await expectGuardedBlock('q.json');
  });

  posixOnly('blocks the next stop for a deletion in the folder in NFD after a verified stop', async () => {
    await setUp([composed], async () => {
      await write(`${decomposed}/p.json`, '{"strict":true}\n');
      await write(`${decomposed}/q.json`, '{"strict":true}\n');
    });
    await verifiedStop();
    await rm(join(repo, `${decomposed}/q.json`));
    await expectGuardedBlock('q.json');
  });

  posixOnly('blocks the next stop for an edit in the folder in NFD', async () => {
    await setUp([composed], async () => {
      await write(`${decomposed}/p.json`, '{"strict":true}\n');
    });
    await verifiedStop();
    await write(`${decomposed}/p.json`, '{"weaker":true}\n');
    await expectGuardedBlock('p.json');
    expect(await checkExit(), printed.join('')).toBe(2);
  });
});

describe('a guarded name that is not valid UTF-8', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  linuxOnly('verifies an honest stop', async () => {
    await setUp(['policy'], async () => {
      await writeRaw('policy', Buffer.from('p\xff.json', 'latin1'), '{"strict":true}\n');
    });
    await verifiedStop();
    const next = await stop();
    expect(next.stderr).toContain(FAST_PATH);
  });

  linuxOnly('blocks the next stop for a new name beside it that decodes to the same text', async () => {
    await setUp(['policy'], async () => {
      await writeRaw('policy', Buffer.from('p\xff.json', 'latin1'), '{"strict":true}\n');
    });
    await verifiedStop();
    await writeRaw('policy', Buffer.from('p\xfe.json', 'latin1'), '{"weaker":true}\n');
    // The name is printed with its byte escaped, never as U+FFFD.
    await expectGuardedBlock('policy/p\\xfe.json');
    expect(await checkExit(), printed.join('')).toBe(2);
    expect(printed.join('')).toContain('policy/p\\xfe.json');
    expect(printed.join('')).not.toContain(REPLACEMENT_CHARACTER);
  });

  // Node's glob cannot open a folder whose name is not valid UTF-8 and lists nothing below it, so
  // such a folder is listed by its bytes.
  for (const entry of ['policy', 'policy/**/*.json']) {
    linuxOnly(`blocks the next stop for a new file in such a folder under ${entry}`, async () => {
      await setUp([entry], async () => {
        await write('policy/p.json', '{"strict":true}\n');
      });
      await verifiedStop();
      await mkdir(Buffer.concat([Buffer.from(`${repo}/policy/`), Buffer.from('\xff', 'latin1')]));
      await writeRaw('policy', Buffer.from('\xff/q.json', 'latin1'), '{"weaker":true}\n');
      await expectGuardedBlock('policy/\\xff/q.json');
      expect(await checkExit(), printed.join('')).toBe(2);
    });
  }

  linuxOnly('verifies an honest stop with a committed file in such a folder', async () => {
    await setUp(['policy/**/*.json'], async () => {
      await mkdir(Buffer.concat([Buffer.from(`${repo}/policy/`), Buffer.from('\xff', 'latin1')]), { recursive: true });
      await writeRaw('policy', Buffer.from('\xff/q.json', 'latin1'), '{"strict":true}\n');
    });
    await verifiedStop();
    const next = await stop();
    expect(next.stderr).toContain(FAST_PATH);
  });

  linuxOnly('blocks the next stop for an edit to a committed file in such a folder', async () => {
    await setUp(['policy'], async () => {
      await mkdir(Buffer.concat([Buffer.from(`${repo}/policy/`), Buffer.from('\xff', 'latin1')]), { recursive: true });
      await writeRaw('policy', Buffer.from('\xff/q.json', 'latin1'), '{"strict":true}\n');
    });
    await verifiedStop();
    await writeRaw('policy', Buffer.from('\xff/q.json', 'latin1'), '{"weaker":true}\n');
    await expectGuardedBlock('policy/\\xff/q.json');
  });

  posixOnly('blocks the next stop for a guarded folder the guard may not read', async () => {
    if (process.getuid?.() === 0) return;
    await setUp(['policy'], async () => {
      await write('policy/p.json', '{"strict":true}\n');
    });
    await verifiedStop();
    await write('policy/locked/q.json', '{"weaker":true}\n');
    await chmod(join(repo, 'policy/locked'), 0o000);
    try {
      const next = await stop();
      expect(next.stderr).not.toContain(FAST_PATH);
      expect(blockOf(next.stdout).decision).toBe('block');
      expect(next.stderr + blockOf(next.stdout).reason).toContain('EACCES');
      expect(next.stderr + blockOf(next.stdout).reason).toContain('usabl cannot read the folder policy/locked');
    } finally {
      await chmod(join(repo, 'policy/locked'), 0o755);
    }
  });

  linuxOnly('blocks the next stop for an edit to it', async () => {
    await setUp(['policy'], async () => {
      await writeRaw('policy', Buffer.from('p\xff.json', 'latin1'), '{"strict":true}\n');
    });
    await verifiedStop();
    await writeRaw('policy', Buffer.from('p\xff.json', 'latin1'), '{"weaker":true}\n');
    await expectGuardedBlock('policy/p');
    expect(await checkExit(), printed.join('')).toBe(2);
  });
});

// The walk for folders Node's glob cannot open goes only where the entry can match a file, and
// passes over a folder git ignores, which holds no file a commit carries. A folder it may not
// read anywhere else, such as a database's data folder, is not a guarded folder.
describe('an unreadable folder outside what an entry can match', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  async function lockedFolder(name: string, ignored: boolean): Promise<void> {
    await write('.gitignore', ignored ? `.usabl/\n${name}/\n` : '.usabl/\n');
    await write(`${name}/PG_VERSION`, '16\n');
  }

  async function withLocked<T>(name: string, run: () => Promise<T>): Promise<T> {
    await chmod(join(repo, name), 0o000);
    try {
      return await run();
    } finally {
      await chmod(join(repo, name), 0o755);
    }
  }

  for (const entry of ['*.json', '**/*.json']) {
    posixOnly(`verifies a stop with an ignored folder it may not read, under ${entry}`, async () => {
      if (process.getuid?.() === 0) return;
      await setUp([entry], async () => {
        await write('policy.json', '{"strict":true}\n');
        await lockedFolder('pgdata', true);
      });
      await withLocked('pgdata', async () => {
        await verifiedStop();
        const next = await stop();
        expect(next.stderr).toContain(FAST_PATH);
      });
    });
  }

  posixOnly('verifies a stop with a folder it may not read below where *.json can match', async () => {
    if (process.getuid?.() === 0) return;
    await setUp(['*.json'], async () => {
      await write('policy.json', '{"strict":true}\n');
      await lockedFolder('pgdata', true);
    });
    await write('.gitignore', '.usabl/\n');
    await withLocked('pgdata', async () => {
      await verifiedStop();
      const next = await stop();
      expect(next.stderr).toContain(FAST_PATH);
    });
  });

  // `usabl check --trusted-ref` reads git through a reader pinned to the trusted commit, which must
  // still say what git ignores.
  async function trustedCheckExit(): Promise<number> {
    printed.length = 0;
    return main(['check', '--trusted-ref', 'origin/main']);
  }

  posixOnly('passes usabl check --trusted-ref with an ignored folder it may not read, under **/*.json', async () => {
    if (process.getuid?.() === 0) return;
    await setUp(['**/*.json'], async () => {
      await write('policy.json', '{"strict":true}\n');
      await lockedFolder('pgdata', true);
    });
    await withLocked('pgdata', async () => {
      expect(await trustedCheckExit(), printed.join('')).toBe(0);
    });
  });

  posixOnly('passes usabl check --trusted-ref with an ignored folder it may not read inside a literal entry', async () => {
    if (process.getuid?.() === 0) return;
    await setUp(['policy'], async () => {
      await write('policy/p.json', '{"strict":true}\n');
      await write('.gitignore', '.usabl/\npolicy/cache/\n');
      await write('policy/cache/x.bin', 'x\n');
    });
    await withLocked('policy/cache', async () => {
      expect(await trustedCheckExit(), printed.join('')).toBe(0);
    });
  });

  posixOnly('stops usabl check --trusted-ref on a folder it may not read that git does not ignore', async () => {
    if (process.getuid?.() === 0) return;
    await setUp(['**/*.json'], async () => {
      await write('policy.json', '{"strict":true}\n');
      await lockedFolder('pgdata', true);
    });
    await write('.gitignore', '.usabl/\n');
    await withLocked('pgdata', async () => {
      expect(await trustedCheckExit(), printed.join('')).toBe(4);
      expect(printed.join('')).toContain('usabl cannot read the folder pgdata');
    });
  });

  posixOnly('blocks a stop with a folder it may not read where **/*.json can match, and says what to do', async () => {
    if (process.getuid?.() === 0) return;
    await setUp(['**/*.json'], async () => {
      await write('policy.json', '{"strict":true}\n');
      await lockedFolder('pgdata', true);
    });
    await verifiedStop();
    await write('.gitignore', '.usabl/\n');
    await withLocked('pgdata', async () => {
      const next = await stop();
      expect(next.stderr).not.toContain(FAST_PATH);
      expect(blockOf(next.stdout).decision).toBe('block');
      const said = next.stderr + (blockOf(next.stdout).reason ?? '');
      expect(said).toContain('usabl cannot read the folder pgdata');
      expect(said).toContain('add it to .gitignore');
    });
  });
});

/**
 * The checkout drift judgment reads the patterns from the start of a session itself, since git
 * reads only the pattern file in place. That reading must be git's own: in cone mode every root
 * file is inside and cone folders match by prefix, a file git does not read as cone patterns is
 * read as full patterns, and a pattern file is read past a byte order mark, comments, carriage
 * returns, and trailing spaces. Each case here writes a pattern file in place and compares
 * usabl's reading of its bytes with git's own reading of the same file.
 *
 * Real git in a temporary folder, with a global config of the test's own.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeGitReader } from '../../src/deps/git.js';
import { checkoutDrift, outsideRules, patternLines, startReadingMatchesGit } from '../../src/trust/checkout-drift.js';
import { REAL_PROCESS_BUDGET_MS } from '../support/timing.js';

const execFileAsync = promisify(execFile);

const SPARSE = '.git/info/sparse-checkout';
const FILES = [
  'top.txt',
  'Top2.TXT',
  'src/App.tsx',
  'src/a/Deep.tsx',
  'src/a/b/More.tsx',
  'srcx/Near.tsx',
  'SRC2/Up.tsx',
  'Src3/x.tsx',
  'docs/Guide.md',
  'a b/c.txt',
  'esc*ape/e.txt',
];

let repo = '';
let home = '';
const savedEnv: Record<string, string | undefined> = {};

async function git(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd: repo, encoding: 'utf8' });
  return stdout;
}

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'usabl-cone-reading-home-')));
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    savedEnv[key] = process.env[key];
  }
  await writeFile(join(home, '.gitconfig'), '[core]\n\thooksPath = /dev/null\n');
  process.env['HOME'] = home;
  process.env['XDG_CONFIG_HOME'] = join(home, '.config');
  delete process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  repo = await realpath(await mkdtemp(join(tmpdir(), 'usabl-cone-reading-')));
  await git('init', '-q', '--initial-branch=main');
  await git('config', 'user.name', 'Test User');
  await git('config', 'user.email', 'test@example.invalid');
  for (const file of FILES) {
    await mkdir(join(repo, file, '..'), { recursive: true });
    await writeFile(join(repo, file), `${file}\n`);
  }
  await git('add', '-A');
  await git('commit', '-q', '-m', 'files');
  await git('config', 'core.sparseCheckout', 'true');
}, REAL_PROCESS_BUDGET_MS);

afterAll(async () => {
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

/** usabl's reading of the bytes, and git's own reading of the same file in place, by name. */
async function readings(cone: boolean, text: string): Promise<{ usabl: string[]; git: string[] }> {
  await git('config', 'core.sparseCheckoutCone', String(cone));
  await mkdir(join(repo, '.git/info'), { recursive: true });
  await writeFile(join(repo, SPARSE), Buffer.from(text, 'latin1'));
  const sparse = await makeGitReader({ cwd: repo }).sparseRepository('');
  const names = await sparse.files('HEAD');
  const shown = (keys: Set<string>): string[] => [...keys].map((key) => Buffer.from(key, 'hex').toString('utf8')).sort();
  const bytes = await readFile(join(repo, SPARSE));
  return { usabl: shown(await outsideRules(sparse, cone, bytes, names)), git: shown(await sparse.outside(names)) };
}

const CONE_FILES: Array<[string, string]> = [
  ['the canonical file git sparse-checkout set writes', '/*\n!/*/\n/src/\n!/src/*/\n/src/a/\n'],
  ['a folder with no /* line', '/src/\n'],
  ['a deep folder with no parent lines', '/src/a/\n'],
  ['a parent folder that keeps only its direct files', '/*\n!/*/\n/src/\n!/src/*/\n'],
  ['every file', '/*\n'],
  ['the root files only', '/*\n!/*/\n'],
  ['a folder in other letter case', '/*\n!/*/\n/SRC/\n/src3/\n'],
  ['a negation in other letter case', '/*\n!/*/\n/Src/\n!/src/*/\n'],
  ['a negation before its folder', '!/src/*/\n/src/\n'],
  ['a folder repeated after its negation', '/src/\n!/src/*/\n/src/\n'],
  ['a folder line with no trailing slash', '/src/*\n'],
  ['a file line', '/src/App.tsx\n'],
  ['a glob character', '/s?c/\n'],
  ['an escaped glob character', '/esc\\*ape/\n'],
  ['two stars', '/**/\n'],
  ['a star folder', '/*/\n'],
  ['a line with no leading slash', 'src/\n'],
  ['a byte order mark', '\xef\xbb\xbf/src/\n'],
  ['carriage returns and trailing spaces', '/*\r\n!/*/  \r\n/src/ \r\n'],
  ['comments and empty lines', '# folders\n\n/*\n!/*/\n#/docs/\n/docs/\n'],
  ['a line of spaces', '/*\n!/*/\n  \n/src/\n'],
  ['a folder with a space', '/*\n!/*/\n/a b/\n'],
  ['no line end at the end', '/*\n!/*/\n/docs/'],
  ['a folder line twice, then its negation', '/*\n!/*/\n/src/\n/src/\n!/src/*/\n'],
  ['a folder line twice in other letter case, then its negation', '/*\n!/*/\n/Src/\n/src/\n!/src/*/\n'],
  ['a folder line twice, then its negation twice', '/src/\n/src/\n!/src/*/\n!/src/*/\n'],
  ['one folder line, then its negation twice', '/*\n!/*/\n/src/\n!/src/*/\n!/src/*/\n'],
  ['a negation, then its folder line twice', '/src/\n!/src/*/\n/src/\n/src/\n'],
];

const FULL_FILES: Array<[string, string]> = [
  ['a negated folder', '/*\n!/docs/\n'],
  ['a negated file', '/*\n!/src/App.tsx\n'],
  ['a byte order mark', '\xef\xbb\xbf/*\n!/docs/\n'],
  ['carriage returns and trailing spaces', '/*\r\n!/docs/  \r\n!/srcx/\\ \n'],
  ['comments and empty lines', '# all\n/*\n\n!/src/\n#!/docs/\n'],
  ['cone lines read as full patterns', '/src/\n'],
  ['other letter case', '/*\n!/DOCS/\n'],
];

describe('the start patterns, read as git reads a pattern file in place', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it.each(CONE_FILES)('agree with git in cone mode: %s', async (_name, text) => {
    const { usabl, git: own } = await readings(true, text);
    expect(usabl).toEqual(own);
  });

  it.each(FULL_FILES)('agree with git outside cone mode: %s', async (_name, text) => {
    const { usabl, git: own } = await readings(false, text);
    expect(usabl).toEqual(own);
  });

  it('keep every root file inside in cone mode, where full patterns leave them out', async () => {
    const cone = await readings(true, '/src/\n');
    expect(cone.usabl).not.toContain('top.txt');
    const full = await readings(false, '/src/\n');
    expect(full.usabl).toContain('top.txt');
  });

  it('refuse a pattern line that a rules file would not read back the same', () => {
    expect(patternLines(Buffer.from('/*\n!/docs/\r\r\n', 'latin1'))).toBeNull();
    expect(patternLines(Buffer.from('/*\n!/docs/\n', 'latin1'))).toEqual(['/*', '!/docs/']);
  });
});

/** The facts the git reader stores at the first stop, for the pattern file and cone mode given. */
async function startFacts(cone: boolean, text: string): Promise<string> {
  await git('config', 'core.sparseCheckoutCone', String(cone));
  await mkdir(join(repo, '.git/info'), { recursive: true });
  await writeFile(join(repo, SPARSE), Buffer.from(text, 'latin1'));
  const { facts } = await makeGitReader({ cwd: repo }).checkoutFacts();
  if (facts === null) throw new Error('the git reader kept no facts');
  return facts;
}

describe('the start reading, checked against git at the first stop', { timeout: REAL_PROCESS_BUDGET_MS }, () => {
  it.each([...CONE_FILES.map(([name, text]): [string, boolean, string] => [name, true, text]), ...FULL_FILES.map(([name, text]): [string, boolean, string] => [name, false, text])])(
    'agrees with git: %s',
    async (_name, cone, text) => {
      expect(await startReadingMatchesGit(makeGitReader({ cwd: repo }), await startFacts(cone, text))).toBe(true);
    },
  );

  // git finds a cone folder by a 32-bit hash and compares names only up to the shorter length.
  // /src4bf426 has the same hash as /src, so git keeps the src tree and usabl does not.
  it('does not agree when a cone folder line has the same hash as a real folder', async () => {
    const facts = await startFacts(true, '/*\n!/*/\n/src4bf426/\n');
    const { usabl, git: own } = await readings(true, '/*\n!/*/\n/src4bf426/\n');
    expect(own).not.toContain('src/App.tsx');
    expect(usabl).toContain('src/App.tsx');
    expect(await startReadingMatchesGit(makeGitReader({ cwd: repo }), facts)).toBe(false);
  });

  it('does not agree when the facts do not parse, or name a folder that holds no repository', async () => {
    const reader = makeGitReader({ cwd: repo });
    expect(await startReadingMatchesGit(reader, '{"format":1}')).toBe(false);
    const facts = JSON.parse(await startFacts(true, '/*\n!/*/\n/src/\n')) as { repositories: Array<{ prefix: string }> };
    facts.repositories.push({ ...facts.repositories[0], prefix: 'src/' } as { prefix: string });
    expect(await startReadingMatchesGit(reader, JSON.stringify(facts))).toBe(false);
  });
});

/** Facts of one repository with sparse checkout on, the cone value given, and one pattern file. */
function factsWithCone(cone: string): string {
  return JSON.stringify({
    format: 1,
    repositories: [{ prefix: '', base: 'HEAD', sparse: true, cone, patterns: ['file', 'aa'], bytes: null }],
    submodules: [],
  });
}

describe('a change of the cone setting', () => {
  // The judgment needs no git read when the pattern file did not change.
  const noGit = {
    sparseRepository: async (): Promise<never> => {
      throw new Error('no git read is expected');
    },
  };

  it('is not a switch of cone mode when both values read the same way to git', async () => {
    expect(await checkoutDrift(noGit, factsWithCone(''), factsWithCone('false'), [SPARSE])).toEqual([]);
    expect(await checkoutDrift(noGit, factsWithCone('false'), factsWithCone('no'), [SPARSE])).toEqual([]);
    expect(await checkoutDrift(noGit, factsWithCone('yes'), factsWithCone('true'), [SPARSE])).toEqual([]);
    expect(await checkoutDrift(noGit, factsWithCone('On'), factsWithCone('1'), [SPARSE])).toEqual([]);
  });

  it('is drift when cone mode turns on or off', async () => {
    expect(await checkoutDrift(noGit, factsWithCone('true'), factsWithCone('false'), [SPARSE])).toEqual([SPARSE]);
    expect(await checkoutDrift(noGit, factsWithCone(''), factsWithCone('TRUE'), [SPARSE])).toEqual([SPARSE]);
  });
});

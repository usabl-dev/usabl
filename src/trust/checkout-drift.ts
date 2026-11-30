/**
 * The checkout drift judgment. The Stop hook pins the sparse checkout and submodule state at the
 * first stop of a session, with the facts that state came from. It stores the facts only when
 * usabl's reading of the start patterns matches git's own reading at that stop. When a later stop
 * finds a state pin changed, this decides from those facts whether the change can make more
 * tracked files read as left out on purpose. Only then is it drift. The git reader collects the
 * facts and runs git; every decision is made here.
 */
import type { GitReader, SparseRepository } from '../contracts/index.js';
import {
  EMPTY_SUBMODULES_NAME,
  SPARSE_STATE_NAME,
  SUBMODULE_KINDS,
  holdsPatternLine,
  type CheckoutFacts,
  type RepositoryFacts,
  type SubmoduleKind,
} from '../deps/worktree.js';

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isRepositoryFacts(value: unknown): value is RepositoryFacts {
  if (typeof value !== 'object' || value === null) return false;
  const facts = value as Record<string, unknown>;
  return (
    typeof facts['prefix'] === 'string' &&
    (facts['base'] === null || typeof facts['base'] === 'string') &&
    typeof facts['sparse'] === 'boolean' &&
    typeof facts['cone'] === 'string' &&
    isStringArray(facts['patterns']) &&
    (facts['bytes'] === null || typeof facts['bytes'] === 'string')
  );
}

/** Facts as checkoutFacts wrote them. Anything else is an error, which the caller reads as drift. */
function parseFacts(text: string): CheckoutFacts {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed === 'object' && parsed !== null) {
    const facts = parsed as Record<string, unknown>;
    const repositories = facts['repositories'];
    const submodules = facts['submodules'];
    if (
      facts['format'] === 1 &&
      Array.isArray(repositories) &&
      repositories.every(isRepositoryFacts) &&
      Array.isArray(submodules) &&
      submodules.every((item) => isStringArray(item) && item.length === 2 && SUBMODULE_KINDS.has(item[1] ?? ''))
    ) {
      return { format: 1, repositories, submodules: submodules as Array<[string, SubmoduleKind]> };
    }
  }
  throw new Error('usabl could not read the stored checkout state facts.');
}

// The pattern bytes of a repository's facts, when the file was regular and held a pattern line:
// the only case where the walk reads any file as left out.
function readablePatterns(facts: RepositoryFacts): Buffer | null {
  if (facts.patterns[0] !== 'file' || facts.bytes === null) return null;
  const bytes = Buffer.from(facts.bytes, 'base64');
  return holdsPatternLine(bytes.toString('latin1')) ? bytes : null;
}

const BYTE_ORDER_MARK = '\xef\xbb\xbf';

/**
 * The patterns git reads from a pattern file, one string of bytes (latin1) for each. git skips a
 * UTF-8 byte order mark at the start, an empty line, and a line that starts with #. It drops one
 * carriage return before the line end, cuts a line at a NUL byte, and drops trailing spaces that
 * no backslash escapes. A rules file gets none of that, so these lines are what usabl writes to
 * one. Null when a line would not read back from a rules file as the same pattern.
 */
export function patternLines(bytes: Buffer): string[] | null {
  let text = bytes.toString('latin1');
  if (text.startsWith(BYTE_ORDER_MARK)) text = text.slice(BYTE_ORDER_MARK.length);
  // git adds a line end after the last byte, so the last line counts with or without one.
  const patterns: string[] = [];
  for (const raw of text.split('\n')) {
    if (raw.length === 0 || raw.startsWith('#')) continue;
    let line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const nul = line.indexOf('\0');
    if (nul >= 0) line = line.slice(0, nul);
    line = trimTrailingSpaces(line);
    if (line.endsWith('\r')) return null;
    patterns.push(line);
  }
  return patterns;
}

// git drops the spaces at the end of a pattern line, unless a backslash escapes the first of them.
function trimTrailingSpaces(line: string): string {
  let lastSpace = -1;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (char === ' ') {
      if (lastSpace < 0) lastSpace = at;
    } else if (char === '\\') {
      at += 1;
      if (at >= line.length) return line;
      lastSpace = -1;
    } else {
      lastSpace = -1;
    }
  }
  return lastSpace < 0 ? line : line.slice(0, lastSpace);
}

/**
 * The rules git builds from cone patterns: whether every file is inside, the folders whose whole
 * tree is inside, and the folders whose direct files are inside, each as `/` and its path. git's
 * table of whole-tree folders holds a folder line once for each time it is written, so this counts
 * them.
 */
interface ConeRules {
  full: boolean;
  recursive: Map<string, number>;
  parent: Set<string>;
}

// git compares cone folders with core.ignorecase by ASCII letters only.
function foldCase(text: string, ignoreCase: boolean): string {
  return ignoreCase ? text.replace(/[A-Z]+/gu, (letters) => letters.toLowerCase()) : text;
}

const GLOB_SPECIAL = new Set(['*', '?', '[', '\\']);

// A cone pattern with its escapes removed and a trailing /* dropped, as git stores it. git reads
// past the end of a pattern that ends in a backslash with nothing after it, so no answer is known.
function conePath(pattern: string): string {
  let result = '';
  for (let at = 0; at < pattern.length; at += 1) {
    if (pattern[at] === '\\') at += 1;
    if (at >= pattern.length) {
      throw new Error('A cone pattern ends in a backslash, so usabl could not compare the patterns.');
    }
    result += pattern[at];
  }
  return result.length > 2 && result.endsWith('/*') ? result.slice(0, -2) : result;
}

/**
 * The cone rules git builds from pattern lines in cone mode, or null when git would not read them
 * as cone patterns. git then warns and reads the same lines as full patterns. This is modeled on
 * git's parser, line by line, but it is not git. The line `/*` puts every file inside and its
 * negation (with a trailing slash) takes that back. A folder line puts its whole tree inside, and
 * a later negation of the folder's subfolders takes one of its lines away and keeps its direct
 * files. So a folder line written twice keeps the whole tree after one negation. It throws for a
 * line git has no defined reading of. git finds folders by a 32-bit hash, which this does not
 * copy, so the first stop checks this reading against git's own (startReadingMatchesGit).
 */
function coneRules(lines: readonly string[], ignoreCase: boolean): ConeRules | null {
  const rules: ConeRules = { full: false, recursive: new Map(), parent: new Set() };
  for (const line of lines) {
    const negative = line.startsWith('!');
    let pattern = negative ? line.slice(1) : line;
    const mustBeFolder = pattern.endsWith('/');
    if (mustBeFolder) pattern = pattern.slice(0, -1);
    if (negative && mustBeFolder && pattern === '/*') {
      rules.full = false;
      continue;
    }
    if (!negative && !mustBeFolder && pattern === '/*') {
      rules.full = true;
      continue;
    }
    if (pattern.length < 2 || !pattern.startsWith('/') || pattern.includes('**')) return null;
    if (!mustBeFolder && pattern !== '/*') return null;
    for (let at = 1; at < pattern.length; at += 1) {
      const char = pattern[at] ?? '';
      const before = pattern[at - 1] ?? '';
      const next = pattern[at + 1] ?? '';
      if (!GLOB_SPECIAL.has(char) || before === '\\') continue;
      if (char === '\\' && GLOB_SPECIAL.has(next)) continue;
      if (before === '/' && char === '*' && next === '') continue;
      return null;
    }
    const key = foldCase(conePath(pattern), ignoreCase);
    const count = rules.recursive.get(key) ?? 0;
    if (pattern.length > 2 && pattern.endsWith('/*')) {
      if (!negative || count === 0) return null;
      rules.parent.add(key);
      if (count === 1) rules.recursive.delete(key);
      else rules.recursive.set(key, count - 1);
      continue;
    }
    if (negative) return null;
    rules.recursive.set(key, count + 1);
    if (rules.parent.has(key)) return null;
  }
  return rules;
}

/**
 * Whether cone rules keep a file, by its name from the repository root, as git decides it: every
 * file when the rules hold all, every file at the root, a file whose folder keeps its direct files,
 * and a file under a folder whose whole tree is inside.
 */
function insideCone(rules: ConeRules, name: string, ignoreCase: boolean): boolean {
  if (rules.full) return true;
  const path = foldCase(`/${name}`, ignoreCase);
  if (rules.recursive.has(path)) return true;
  let slash = path.lastIndexOf('/');
  if (slash === 0) return true;
  if (rules.parent.has(path.slice(0, slash))) return true;
  while (slash > 0) {
    if (rules.recursive.has(path.slice(0, slash))) return true;
    slash = path.lastIndexOf('/', slash - 1);
  }
  return false;
}

/**
 * usabl's reading of the paths, by name in hex, that a pattern file leaves out of a sparse
 * checkout, in the mode git reads it in. In cone mode, every file at the root of the repository is
 * inside, and the cone folders are matched by prefix. A file git does not read as cone patterns,
 * and every file outside cone mode, is read by git as full patterns from a rules file. A path is
 * left out only when both case readings say so, as the walk reads it. When git cannot answer, or a
 * line cannot be passed to git as the same pattern, this throws, and the caller reads that as
 * drift. This reading is trusted only where it was checked against git's own reading of the file
 * in place.
 */
export async function outsideRules(
  repo: Pick<SparseRepository, 'insideFullPatterns'>,
  cone: boolean,
  patterns: Buffer,
  names: readonly Buffer[],
): Promise<Set<string>> {
  const lines = patternLines(patterns);
  if (lines === null) {
    throw new Error('A sparse pattern line cannot be compared, so usabl could not compare the patterns.');
  }
  const inside = new Set<string>();
  for (const ignoreCase of [false, true]) {
    const rules = cone ? coneRules(lines, ignoreCase) : null;
    if (rules === null) {
      for (const key of await repo.insideFullPatterns(lines, names, ignoreCase)) inside.add(key);
      continue;
    }
    for (const name of names) {
      if (insideCone(rules, name.toString('latin1'), ignoreCase)) inside.add(name.toString('hex'));
    }
  }
  return new Set(names.map((name) => name.toString('hex')).filter((key) => !inside.has(key)));
}

function sameKeys(one: ReadonlySet<string>, other: ReadonlySet<string>): boolean {
  return one.size === other.size && [...one].every((key) => other.has(key));
}

/**
 * Whether git reads a core.sparseCheckoutCone value as true, by git's rules for a boolean: true,
 * yes, on, or a whole number other than 0 (with an optional k, m, or g after it), in any letter
 * case. An unset or empty value is false. The git reader stores the value as `git config --bool`
 * prints it, so this matters only for facts written some other way.
 */
export function readsAsTrue(value: string): boolean {
  const text = value.trim().toLowerCase();
  if (text === 'true' || text === 'yes' || text === 'on') return true;
  const number = /^[+-]?([0-9]+)[kmg]?$/u.exec(text);
  return number !== null && /[1-9]/u.test(number[1] ?? '');
}

/**
 * Whether usabl's reading of the start patterns is git's own, checked at the first stop of a
 * session before the facts are stored. For each repository the facts hold with sparse checkout on
 * and a pattern line, usabl reads the stored pattern bytes in the stored mode, and git reads the
 * pattern file in place, both on every file of the commit the walk reads that repository against.
 * Any difference, or a read that fails, gives false, and the caller then stores no facts, so any
 * later change to the state is drift. This keeps a reading usabl cannot match, such as two cone
 * folder lines that git finds by the same hash, from widening the start set.
 */
export async function startReadingMatchesGit(git: Pick<GitReader, 'sparseRepository'>, factsText: string): Promise<boolean> {
  try {
    const facts = parseFacts(factsText);
    for (const repository of facts.repositories) {
      if (!repository.sparse) continue;
      const patterns = readablePatterns(repository);
      if (patterns === null || repository.base === null) continue;
      const repo = await git.sparseRepository(repository.prefix);
      if (!repo.sparse) return false;
      const names = await repo.files(repository.base);
      if (names.length === 0) continue;
      const byGit = await repo.outside(names);
      const byUsabl = await outsideRules(repo, readsAsTrue(repository.cone), patterns, names);
      if (!sameKeys(byGit, byUsabl)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the sparse checkout state now can read more tracked files as left out on purpose than
 * the state at the start of the session did. Both sets of patterns are applied to the same paths:
 * every file of the commit the walk reads each repository against now, each read in the mode git
 * reads it in. Sparse checkout turned off, or patterns that only select more, are not drift.
 * Sparse checkout turned on, or cone mode turned on or off, in any repository the walk reads, is
 * drift. So is a pattern file that is not a regular file of patterns now or was not at the start,
 * and current patterns that usabl reads otherwise than git does. The start patterns are read by
 * usabl alone here; the facts were stored only after that reading matched git's at the first stop.
 */
async function sparseDrift(git: Pick<GitReader, 'sparseRepository'>, start: CheckoutFacts, now: CheckoutFacts): Promise<boolean> {
  for (const current of now.repositories) {
    if (!current.sparse) continue;
    const before = start.repositories.find((facts) => facts.prefix === current.prefix);
    if (before === undefined || !before.sparse) return true;
    // git reads the same file in another way in each mode, so a change of mode is drift. An unset
    // value and false both mean full patterns, so a change between them is not a change of mode.
    const cone = readsAsTrue(current.cone);
    if (readsAsTrue(before.cone) !== cone) return true;
    if (JSON.stringify(before.patterns) === JSON.stringify(current.patterns)) continue;
    const startPatterns = readablePatterns(before);
    const nowPatterns = readablePatterns(current);
    if (startPatterns === null || nowPatterns === null) return true;
    // A submodule whose recorded commit is not there is read with no tracked file at all.
    if (current.base === null) continue;
    const repo = await git.sparseRepository(current.prefix);
    if (!repo.sparse) return true;
    const names = await repo.files(current.base);
    if (names.length === 0) continue;
    const outsideNow = await repo.outside(names);
    const outsideNowByRules = await outsideRules(repo, cone, nowPatterns, names);
    // git reads only the pattern file in place, so the start patterns are read by usabl's own
    // reading. If that reading of the current patterns is not what the walk reads, it cannot be
    // trusted for the start patterns either.
    if (!sameKeys(outsideNow, outsideNowByRules)) return true;
    const outsideStart = await outsideRules(repo, cone, startPatterns, names);
    if ([...outsideNow].some((key) => !outsideStart.has(key))) return true;
  }
  return false;
}

/**
 * Whether a submodule folder that held anything other than nothing at the start of the session is
 * empty now. The walk reads an empty folder as a submodule never set up, so an emptied one hides
 * its files. A folder empty at the start, or a submodule the session's commits brought in, that is
 * empty now hides nothing the start of the session read.
 */
function submoduleDrift(start: CheckoutFacts, now: CheckoutFacts): boolean {
  const before = new Map(start.submodules);
  return now.submodules.some(([name, kind]) => {
    const was = before.get(name);
    return kind === 'empty' && was !== undefined && was !== 'empty';
  });
}

/**
 * Of the checkout state names given, the ones whose change since the start facts can make more
 * tracked files read as left out on purpose. `now` must come from the same stop. A name this does
 * not know is drift. It throws when it cannot decide, and the caller reads that as drift.
 */
export async function checkoutDrift(
  git: Pick<GitReader, 'sparseRepository'>,
  startText: string,
  nowText: string,
  names: readonly string[],
): Promise<string[]> {
  const start = parseFacts(startText);
  const now = parseFacts(nowText);
  const drift: string[] = [];
  for (const name of [...new Set(names)].sort()) {
    if (name === EMPTY_SUBMODULES_NAME) {
      if (submoduleDrift(start, now)) drift.push(name);
    } else if (name === SPARSE_STATE_NAME) {
      if (await sparseDrift(git, start, now)) drift.push(name);
    } else {
      drift.push(name);
    }
  }
  return drift;
}

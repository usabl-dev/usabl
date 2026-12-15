/**
 * Readers that read one ref name at one commit. `usabl check --trusted-ref <name>` finds the commit
 * the name gives once, when it starts, and reads every trusted file there. Read by name, each read
 * found the name again, so a process that moved the ref while the check ran made the guard compare
 * one commit and the run read the waivers of another: a waiver the guard never compared waived an
 * accessibility barrier, and the check passed.
 *
 * The run still gets the name, so what it prints names the ref the person typed. Only the readers
 * change what the name reads.
 */
import type { Deps, GitReader, HistoryReader } from '../contracts/index.js';

/** A git reader that reads `name` as `commit` wherever a ref is asked for. */
export function gitReaderAtCommit(git: GitReader, name: string, commit: string): GitReader {
  const at = (ref: string): string => (ref === name ? commit : ref);
  const { blobSize, commitOf, ignores, ignoredAmong } = git;
  return {
    // What git ignores is read from the working tree, at no ref. Without it, the guard's walk read
    // every unreadable folder, even one git ignores, as a reason to stop, and the walk of links
    // inside a glob part asked about each path on its own.
    ...(ignores === undefined ? {} : { ignores: (path: string) => ignores.call(git, path) }),
    ...(ignoredAmong === undefined ? {} : { ignoredAmong: (paths: readonly string[]) => ignoredAmong.call(git, paths) }),
    writeTree: () => git.writeTree(),
    indexedTree: () => git.indexedTree(),
    show: (ref, path) => git.show(at(ref), path),
    ...(blobSize === undefined ? {} : { blobSize: (ref: string, path: string) => blobSize.call(git, at(ref), path) }),
    ...(commitOf === undefined ? {} : { commitOf: (ref: string) => commitOf.call(git, at(ref)) }),
    listEntries: (ref, paths, options) => git.listEntries(at(ref), paths, options),
    statusZ: () => git.statusZ(),
    diffNameOnly: (ref) => git.diffNameOnly(at(ref)),
    checkoutState: () => git.checkoutState(),
    checkoutFacts: () => git.checkoutFacts(),
    sparseRepository: (prefix) => git.sparseRepository(prefix),
    lsTree: (ref, paths) => git.lsTree(at(ref), paths),
    lsFiles: (ref, prefix) => git.lsFiles(at(ref), prefix),
    lsFilesUnder: (ref, prefixes) => git.lsFilesUnder(at(ref), prefixes),
    headRef: () => git.headRef(),
    tracksFileMode: () => git.tracksFileMode(),
  };
}

/**
 * A history reader that judges a run whose base is `name` as of `commit`. Every optional method of
 * the reader is passed on: a run reads a missing one as a weaker reader. A wrapper that drops
 * isShallow makes the CI judge read a shallow clone's cut history as complete and verify a change a
 * full clone blocks. test/deps/reader-wrappers.test.ts fails when a method of the interface is not
 * passed on.
 */
export function historyReaderAtCommit(history: HistoryReader, name: string, commit: string): HistoryReader {
  const { ancestorsAmong, commitParents, commitsAfter, isShallow, listCommits } = history;
  return {
    ref: history.ref,
    resolveCommit: (ref) => history.resolveCommit(ref === name ? commit : ref),
    listFiles: (at) => history.listFiles(at),
    readFile: (at, path) => history.readFile(at, path),
    isAncestor: (at, of) => history.isAncestor(at, of),
    ...(ancestorsAmong === undefined ? {} : { ancestorsAmong: (ids: readonly string[], of: string) => ancestorsAmong.call(history, ids, of) }),
    ...(commitParents === undefined ? {} : { commitParents: (ids: readonly string[]) => commitParents.call(history, ids) }),
    ...(listCommits === undefined ? {} : { listCommits: (at: string, limit: number) => listCommits.call(history, at, limit) }),
    ...(commitsAfter === undefined ? {} : { commitsAfter: (of: string, since: string) => commitsAfter.call(history, of, since) }),
    ...(isShallow === undefined ? {} : { isShallow: () => isShallow.call(history) }),
  };
}

/** The deps with every ref reader reading `name` as `commit`. */
export function depsAtCommit(deps: Deps, name: string, commit: string): Deps {
  const { history, ...rest } = deps;
  return {
    ...rest,
    git: gitReaderAtCommit(deps.git, name, commit),
    ...(history === undefined ? {} : { history: historyReaderAtCommit(history, name, commit) }),
  };
}

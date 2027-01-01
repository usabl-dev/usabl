import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { makeFsGlob } from '../deps/fs.js';
import { readStorageStateEnv } from '../deps/session.js';
import { formatInitReport, inferInit, POLICY_FILES, writeInitDrafts, type InitFs, type WriteInitResult } from '../init/index.js';
import { shownError } from '../init/shown-text.js';
import {
  DOCS_MANIFEST_PATH,
  formatDocsInitReport,
  inferDocsInit,
  writeDocsInitDraft,
  type DocsInitFs,
  type WriteDocsInitResult,
} from '../init/docs/index.js';
import { boundedCommand, isOutsideProject, makeProjectFiles, outsideProjectRefusal } from '../install/project-files.js';
import type { CliOptions } from '../surfaces/cli.js';
import { scrubString } from '../surfaces/scrub.js';
import { command } from './command.js';
import { isErrnoException, refuseOutsideProject } from './project.js';

/**
 * init's realpath port. The real path of a path in the folder usabl runs in, through symbolic
 * links, relative to that folder's own real path and with forward slashes. On another drive it is
 * absolute, written with a leading slash so init reads it as outside. Null when nothing is there,
 * and when no folder can be reached there: a symbolic link loop (ELOOP) or a path through a file
 * (ENOTDIR). init then gives its refusal for a folder it cannot use, not a raw system error.
 */
async function realpathFromRoot(path: string): Promise<string | null> {
  let real: string;
  try {
    real = await realpath(path);
  } catch (error) {
    if (isErrnoException(error) && (error.code === 'ENOENT' || error.code === 'ELOOP' || error.code === 'ENOTDIR')) {
      return null;
    }
    throw error;
  }
  const fromRoot = relative(await realpath(process.cwd()), real).split(sep).join('/');
  return isAbsolute(fromRoot) && !fromRoot.startsWith('/') ? `/${fromRoot}` : fromRoot;
}

export type InitInput = Pick<CliOptions, 'app' | 'docs' | 'force'>;

export const runInitCommand = command<InitInput, WriteInitResult | WriteDocsInitResult>(async (opts, output) => {
  // Init is a generator, not a check. Returning here keeps draft writes off
  // the verdict path and prevents a same-run consume of the new sidecar.
  const globber = makeFsGlob();
  // The files init writes are read, to see whether one is already there, and written only as real
  // files inside this folder. Any link at one stops init with exit 2 before it writes anything.
  const projectFiles = makeProjectFiles(process.cwd(), { realFiles: true });
  output.written = projectFiles.written;
  const boundary = { realFiles: true, stderr: output.stderr };
  const ownFiles = (own: readonly string[]): Pick<InitFs, 'readFile' | 'writeFile'> => ({
    readFile: (path) => (own.includes(path) ? projectFiles.readFile(path) : globber.readFile(path)),
    writeFile: (path, contents) => projectFiles.writeFile(path, contents),
  });
  // The refusal for a link that appeared after the check, with the files already written.
  const initRefusal = (error: unknown): number => {
    if (!isOutsideProject(error)) throw error;
    const message = outsideProjectRefusal(error, projectFiles.written, boundedCommand('usabl init'));
    output.stderr(`usabl: ${scrubString(message)}\n`);
    return 2;
  };

  if (opts.docs) {
    // --docs drafts the usabl.docs.json sidecar for the detected docs format. It is a
    // separate onboarding from app-config init: a docs repo has no usabl.config.json to draft.
    const docsInitFs: DocsInitFs = { glob: globber.glob, ...ownFiles([DOCS_MANIFEST_PATH]) };
    let draft;
    try {
      // The adapter throws when it detects a format but cannot map a single page. A wrong
      // mapping is worse than a gap, so that surfaces as an error rather than a silent draft.
      draft = await inferDocsInit(docsInitFs);
    } catch (err) {
      // A file read error names a repository path, which can hold a control sequence.
      output.stderr(`usabl: ${shownError(err)}\n`);
      return 2;
    }
    if (draft === null) {
      // Deferred formats (Antora, MkDocs, Docusaurus) and no-docs repos are a clean no-op,
      // not a failure: there is simply no docs surface init can draft here.
      output.stdout(
        'No supported docs format detected (looked for a Pantheon titles/*/master.adoc or an AsciiBinder _topic_maps/_topic_map.yml). Nothing written.\n',
      );
      return 0;
    }
    if ((await refuseOutsideProject('usabl init', [DOCS_MANIFEST_PATH], boundary)) !== null) return 2;
    let result;
    try {
      result = await writeDocsInitDraft(docsInitFs, draft, { force: opts.force });
    } catch (error) {
      return initRefusal(error);
    }
    output.result = result;
    output.stdout(formatDocsInitReport(draft, result));
    return result.ok ? 0 : 2;
  }

  const initFs: InitFs = { glob: globber.glob, ...ownFiles(POLICY_FILES), realpath: realpathFromRoot };
  let draft;
  try {
    // Init throws when a derived screen id is one the parser would refuse, when it finds more
    // than one app and no --app, and when it finds no UI files. Each of those drafts would hide
    // a screen or read as idle, so the refusal surfaces as an error and nothing is written, the
    // same way docs init refuses.
    draft = await inferInit(initFs, {
      sessionConfigured: readStorageStateEnv(process.env) !== null,
      ...(opts.app === undefined ? {} : { appDir: opts.app }),
    });
  } catch (err) {
    // A file read error names a repository path, which can hold a control sequence.
    output.stderr(`usabl: ${shownError(err)}\n`);
    return 2;
  }
  // Both files are checked before either is written, so a link at the second one does not leave the
  // first one written.
  if ((await refuseOutsideProject('usabl init', POLICY_FILES, boundary)) !== null) return 2;
  let result;
  try {
    result = await writeInitDrafts(initFs, draft, { force: opts.force });
  } catch (error) {
    return initRefusal(error);
  }
  output.result = result;
  output.stdout(formatInitReport(draft, result));
  return result.ok ? 0 : 2;
});

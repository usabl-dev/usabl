/**
 * Local receipt store for stop-hook fast-path re-checks.
 * This unit persists and loads local state only.
 * It must never mint a verdict, infer trust, or throw on corrupt local files.
 *
 * The receipt lives in the work tree, where a file can be a symbolic link that someone else
 * committed. A write that followed it would land on any file the user can write, and in the CI
 * judge the pull request head would pick the target. So the real store refuses a link at the
 * folder or the file, writes a temp file opened with no-follow and exclusive create, and renames
 * it into place, as the session pin store does.
 *
 * The read keeps the same rule. The tree id a receipt is checked against does not cover every file
 * a link can reach, so a receipt behind a link of any kind, inside the repository or out, reads as
 * no receipt. usabl never saves one there. symbolicLinkAt is the one check for both. The one-use
 * bypass file is read here too, and by the same rule.
 */
import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import type { Receipt, Result } from '../contracts/index.js';
import { readRegularText, type ReadRefusals } from '../deps/regular-file.js';
import { symbolicLinkAt } from '../deps/symbolic-link.js';
import { isSessionHash } from '../evidence/session-binding.js';
import { boundField } from '../output/bounded-text.js';
import { neutralize } from '../primitives/neutralize.js';
import { frameUntrustedBlock } from './scrub.js';
import type { CheckCommand } from './stop-hook-scope.js';

export const RECEIPT_DIR = '.usabl';
export const RECEIPT_PATH = '.usabl/receipt.json';
export const BYPASS_ONCE_PATH = '.usabl/bypass-once';

export interface ReceiptFs {
  readFile(path: string): Promise<string | null>;
  writeFile(path: string, contents: string): Promise<void>;
  mkdir(path: string): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

// A count is a whole number, zero or more. JSON can hold a fraction, a negative number, and, from
// an exponent too large for a double, Infinity, and none of them is a count of anything.
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isApplicabilitySummary(value: unknown): value is Receipt['applicability'] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry['screenId'] === 'string' &&
        isCount(entry['applied']) &&
        isCount(entry['abstained']),
    )
  );
}

// Optional, so a receipt minted before engines existed still loads. When present it must be a map
// of engine id to version string, or the receipt is corrupt and is treated as absent.
function isEngineVersions(value: unknown): boolean {
  return value === undefined || (isRecord(value) && Object.values(value).every((version) => typeof version === 'string'));
}

function isReceipt(value: unknown): value is Receipt {
  if (!isRecord(value)) {
    return false;
  }
  const scannerVersions = value['scannerVersions'];
  const coverage = value['coverage'];
  const findingsSummary = value['findingsSummary'];

  return (
    // A version 1 receipt has no history binding. Reading it as not found triggers one full run.
    value['schemaVersion'] === 2 &&
    typeof value['sourceTree'] === 'string' &&
    (value['baseRevision'] === null || typeof value['baseRevision'] === 'string') &&
    (value['historyHead'] === null || typeof value['historyHead'] === 'string') &&
    typeof value['policyHash'] === 'string' &&
    // Absent in a receipt minted before local files were bound. It loads, and verify fails it.
    (value['localFilesHash'] === undefined || typeof value['localFilesHash'] === 'string') &&
    typeof value['runnerVersion'] === 'string' &&
    isRecord(scannerVersions) &&
    typeof scannerVersions['axeCore'] === 'string' &&
    typeof scannerVersions['playwright'] === 'string' &&
    typeof scannerVersions['chromium'] === 'string' &&
    isEngineVersions(scannerVersions['engines']) &&
    isStringArray(value['surfaces']) &&
    isRecord(coverage) &&
    isStringArray(coverage['checked']) &&
    isStringArray(coverage['notCovered']) &&
    isApplicabilitySummary(value['applicability']) &&
    value['verdict'] === 'verified' &&
    isRecord(findingsSummary) &&
    isCount(findingsSummary['new']) &&
    isCount(findingsSummary['carried']) &&
    isCount(findingsSummary['fixed']) &&
    isCount(findingsSummary['unverified']) &&
    isCount(value['activeWaivers']) &&
    // Absent in a receipt saved before the accepted debt was recorded. The Stop hook does not answer
    // a session from such a receipt.
    (value['acceptedDebt'] === undefined || typeof value['acceptedDebt'] === 'string') &&
    // Absent in a receipt whose run judged no tip of the trusted branch, and in one an older usabl
    // saved. The Stop hook then answers from it only when it judges no tip either.
    (value['mainTip'] === undefined || typeof value['mainTip'] === 'string') &&
    // Absent in a receipt saved before the session was recorded. The Stop hook answers from no such
    // receipt.
    (value['sessionHash'] === undefined || isSessionHash(value['sessionHash'])) &&
    typeof value['mintedAt'] === 'string'
  );
}

/**
 * What a save did. A refusal says what happened, what it means, and what to do. Its words are fixed
 * text, and any error text it carries is inside the untrusted frame.
 */
export type ReceiptSave = { status: 'saved' } | { status: 'refused'; message: string };

/**
 * Thrown by a receipt file system that will not write through a link or onto something that is
 * not a regular file. `path` is the repository path in the way, and the reason is fixed text that
 * names it. Neither ever names a link target.
 */
export class ReceiptWriteRefused extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`${path} ${reason}`);
  }
}

const NOT_SAVED_CONSEQUENCE =
  'The verdict of this run stands, but the next stop runs the full check again instead of using a stored run record.';

/**
 * Any failed save leaves the verdict as it was and says so. A refusal names the repository path in
 * the way in fixed text. Any other failure, such as a folder usabl may not write to, prints only
 * the first line of the error, neutralized and inside the untrusted frame, because error text can
 * name a path from the environment.
 */
export async function saveReceipt(
  fs: ReceiptFs,
  receipt: Receipt,
  // The check the fix names. A receipt that binds a starting commit comes again only from usabl
  // check --branch-scope, because a plain usabl check binds none.
  checkCommand: CheckCommand = 'usabl check',
): Promise<ReceiptSave> {
  // Receipt files stay local and gitignored so fast-path trust cannot become a committed self-accept.
  try {
    await fs.mkdir(RECEIPT_DIR);
    await fs.writeFile(RECEIPT_PATH, JSON.stringify(receipt, null, 2));
  } catch (err) {
    if (err instanceof ReceiptWriteRefused) {
      return {
        status: 'refused',
        message:
          `NOT saved - usabl did not save the run record for this run because ${err.message}. ${NOT_SAVED_CONSEQUENCE} ` +
          `To fix: remove ${err.path}, then run ${checkCommand} or stop again.`,
      };
    }
    const reason = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0] ?? '';
    return {
      status: 'refused',
      message: [
        'NOT saved - usabl did not save the run record for this run because the write failed ' +
          `(the reason is under "reason" in the untrusted text below). ${NOT_SAVED_CONSEQUENCE} ` +
          `To fix: make sure usabl can write ${RECEIPT_PATH} in this repository, then run ${checkCommand} or stop again.`,
        frameUntrustedBlock([`reason: ${boundField(neutralize(reason), 'gapReason')}`]),
      ].join('\n'),
    };
  }
  return { status: 'saved' };
}

/**
 * The receipt a run leaves on disk, or null. Only a verified run has one. A CI run saves none: the
 * work tree there belongs to the pull request, and a CI runner never takes the stop hook fast path.
 * `acceptedDebt` is the pin of the debt the run judged with (see src/trust/debt-pin.ts), which the
 * receipt carries so the Stop hook can tell whether it was minted under more debt than a session pinned.
 * `mainTip` is the tip of the trusted branch the run was also judged against, or null for none, so the
 * Stop hook answers from the receipt only while it would judge against the same tip.
 * `sessionHash` is the session the run used (see src/evidence/session-binding.ts), so the Stop hook
 * answers from the receipt only with the same one. All three go into the copy that is saved, never into
 * the result, so no output holds them.
 */
export function receiptToSave(
  result: Pick<Result, 'verdict' | 'receipt'>,
  options: { ci: boolean; acceptedDebt?: string | null; mainTip?: string | null; sessionHash?: string | null },
): Receipt | null {
  if (options.ci || result.verdict !== 'verified' || result.receipt === null) {
    return null;
  }
  const debt = options.acceptedDebt ?? null;
  const tip = options.mainTip ?? null;
  const session = options.sessionHash ?? null;
  if (debt === null && tip === null && session === null) return result.receipt;
  return {
    ...result.receipt,
    ...(debt === null ? {} : { acceptedDebt: debt }),
    ...(tip === null ? {} : { mainTip: tip }),
    ...(session === null ? {} : { sessionHash: session }),
  };
}

// Zero where the platform has no such flag. The lstat check before the open covers that case.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const RECEIPT_FILE_MODE = 0o600;

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/**
 * The real receipt file system, rooted at the repository root. The receipt and the bypass file are
 * never read through a link: one at .usabl or at the file, inside the repository or out, reads as no
 * file. A read of any other path follows the plain path. Writes never follow a link: the folder and the file are
 * checked with lstat, a temp file in the same folder is opened with O_NOFOLLOW and O_EXCL, and a
 * rename puts it in place. A rename replaces the name and never follows a link at the target.
 */
export function makeReceiptFs(root: string, refusals?: ReadRefusals): ReceiptFs {
  return {
    readFile: async (path) => {
      if ((path === RECEIPT_PATH || path === BYPASS_ONCE_PATH) && (await symbolicLinkAt(root, path)) !== null) return null;
      try {
        // A pipe at the receipt or the bypass file is refused without waiting. See regular-file.ts.
        return await readRegularText(resolve(root, path), { name: path, ...(refusals === undefined ? {} : { refusals }) });
      } catch (err) {
        // Nothing there, a path below a regular file, or a folder. Each file read here may be
        // missing, and .usabl can be a file, so none of these ends a stop.
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
          return null;
        }
        throw err;
      }
    },
    mkdir: async (path) => {
      const link = await symbolicLinkAt(root, path);
      if (link !== null) {
        throw new ReceiptWriteRefused(link, 'is a symbolic link');
      }
      const absolute = resolve(root, path);
      const stats = await lstatOrNull(absolute);
      if (stats === null) {
        await mkdir(absolute, { recursive: true });
        return;
      }
      if (!stats.isDirectory()) {
        throw new ReceiptWriteRefused(path, 'is not a folder');
      }
    },
    writeFile: async (path, contents) => {
      const link = await symbolicLinkAt(root, path);
      if (link !== null) {
        throw new ReceiptWriteRefused(link, 'is a symbolic link');
      }
      const absolute = resolve(root, path);
      const folder = dirname(absolute);
      const folderName = dirname(path);
      const folderStats = await lstatOrNull(folder);
      if (folderStats === null || !folderStats.isDirectory()) {
        throw new ReceiptWriteRefused(folderName, 'is not a folder');
      }
      const fileStats = await lstatOrNull(absolute);
      if (fileStats !== null && !fileStats.isFile()) {
        throw new ReceiptWriteRefused(path, 'is not a regular file');
      }
      const tempPath = resolve(folder, `.${basename(absolute)}.${randomBytes(8).toString('hex')}.tmp`);
      let handle: FileHandle | null = null;
      try {
        handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, RECEIPT_FILE_MODE);
        await handle.writeFile(contents, { encoding: 'utf8' });
        await handle.sync();
        await handle.close();
        handle = null;
        await rename(tempPath, absolute);
      } finally {
        if (handle !== null) {
          await handle.close().catch(() => undefined);
        }
        // After the rename the temp name is gone. After a failure it is a stray file.
        await unlink(tempPath).catch(() => undefined);
      }
    },
  };
}

export async function loadReceipt(fs: Pick<ReceiptFs, 'readFile'>): Promise<Receipt | null> {
  const raw = await fs.readFile(RECEIPT_PATH);
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isReceipt(parsed) ? parsed : null;
  } catch {
    // Corrupt local state returns null so the hook can disclose and continue instead of wedging.
    return null;
  }
}

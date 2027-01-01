import { runBaseline, type BaselineFs, type BaselineOutcome } from '../baseline/index.js';
import { buildDeps } from '../deps/build.js';
import { EVIDENCE_FLOOR_PATH } from '../evidence/floor.js';
import { dueDateFrom, pastDueRefusal } from '../history/policy.js';
import { makeProjectFiles } from '../install/project-files.js';
import { loadConfig } from '../intake/load-config.js';
import type { CliOptions } from '../surfaces/cli.js';
import { command } from './command.js';
import { floorThroughLink, refuseOutsideProject } from './project.js';

export type BaselineInput = Pick<CliOptions, 'configPath' | 'due' | 'partial' | 'trustedRef'>;

export const runBaselineCommand = command<BaselineInput, BaselineOutcome>(async (opts, output) => {
  // Baseline is an explicit local generator. It writes only the floor draft and returns.
  const due = opts.due === undefined ? undefined : dueDateFrom(opts.due);
  if (due === null) {
    output.stderr('usabl: --due must be a date such as 2027-03-01, or an ISO-8601 UTC timestamp such as 2027-03-01T00:00:00.000Z. Nothing was scanned or written.\n');
    return 2;
  }
  const pastDue = due === undefined ? null : pastDueRefusal(due, new Date().toISOString());
  if (pastDue !== null) {
    output.stderr(`usabl: ${pastDue}\n`);
    return 2;
  }
  const config = await loadConfig(opts.configPath, output.warn);
  // The floor is written only inside this folder. A link at it that leads out is refused before
  // the scan, so the browser never starts for a floor that cannot be written. A link that stays
  // inside is followed only to a file that already is a floor (floor/linked.ts).
  if ((await refuseOutsideProject('usabl baseline', [EVIDENCE_FLOOR_PATH], { stderr: output.stderr })) !== null) return 2;
  const deps = await buildDeps(config, {
    warn: output.warn,
    ...(opts.trustedRef === null ? {} : { trustedRef: opts.trustedRef }),
  });
  try {
    const floorFiles = makeProjectFiles(process.cwd());
    output.written = floorFiles.written;
    const baselineFs: BaselineFs = {
      writeFile: floorFiles.writeFile,
      readThroughLink: floorThroughLink(floorFiles),
    };
    const outcome = await runBaseline(deps, config, baselineFs, {
      ...(opts.trustedRef === null ? {} : { trustedRef: opts.trustedRef }),
      partial: opts.partial,
      ...(due === undefined ? {} : { due }),
      ...(output.streams.onScreen ? { onScreen: output.streams.onScreen } : {}),
    });
    output.result = outcome;
    if (outcome.exitCode === 0) {
      output.stdout(`${outcome.message}\n`);
    } else {
      output.stderr(`usabl: ${outcome.message}\n`);
    }
    return outcome.exitCode;
  } finally {
    await deps.browser.close();
  }
});

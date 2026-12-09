/**
 * What `check --isolated-browser` does around one run. It reads the origins the browser may reach
 * from the trusted ref (never from the head's working tree when a ref is given), checks the build
 * digest the workflow handed it, counts the requests the browser blocks, and adds the judge block
 * to the Result. It decides nothing: blocked requests reach the gate as coverage gaps, which the
 * check runner adds per screen.
 *
 * With a trusted ref it also hands back the trusted usabl.config.json, parsed, and the judge runs
 * on it: every runtime setting, such as the readiness budget, comes from the trusted commit. The
 * head's copy is only compared with it by the guard, so a head that breaks or rewrites the file
 * is reported as a policy change instead of steering or stopping the judge.
 */
import type { Result, UsablConfig } from '../contracts/index.js';
import { parseConfigText } from '../intake/load-config.js';
import { uiFileGlobsRefusal } from '../intake/ui-file-globs.js';
import { judgeDisclosure } from './disclosure.js';
import { allowedOriginsFrom, blockedOriginLabel, type BrowserIsolation } from './request-filter.js';

export interface PrepareJudgeInput {
  trustedRef: string | null;
  configPath: string;
  buildDigestEnv: string | undefined;
  readAtRef: (ref: string, path: string) => Promise<string | null>;
  readWorking: (path: string) => Promise<string | null>;
  log: (text: string) => void;
}

export type PreparedJudge =
  // config is the trusted config, or null when there is no trusted ref or it has no readable
  // config. In the second case the caller must not take runtime settings from the head.
  | { ok: true; isolation: BrowserIsolation; config: UsablConfig | null; finish: (result: Result) => Result }
  // exitCode 2 is a workflow error, such as a bad build digest. 4 is a trusted config that cannot
  // be used, the same as any other config error.
  | { ok: false; message: string; exitCode: 2 | 4 };

// The settings that change how the judge runs rather than what it plans. When the trusted ref has
// no readable config, the head's copy is still used to plan, and these are taken out of it, so the
// engine defaults apply instead of the head's.
export function withoutRuntimeSettings(config: UsablConfig): UsablConfig {
  const {
    readyTimeoutMs: _ready,
    signalTimeoutMs: _signal,
    browserSandbox: _sandbox,
    judge: _judge,
    keyboardWalk: _keyboardWalk,
    ...rest
  } = config;
  return rest;
}

// The trusted config is parsed with the same checks and warnings as the working-tree loader. In CI
// the judge runs on this config, so a URL with a query or a fragment in it is warned about here, on
// stderr, where the working-tree loader warns. The warning names the field, never the value, and it
// never refuses the config or changes the verdict.
function parseTrusted(raw: string | null, log: (text: string) => void): UsablConfig | null {
  if (raw === null) return null;
  try {
    return parseConfigText(raw, (line) => log(`${line}\n`));
  } catch {
    return null;
  }
}

export async function prepareJudge(input: PrepareJudgeInput): Promise<PreparedJudge> {
  const digestCheck = judgeDisclosure(0, input.buildDigestEnv);
  if (!digestCheck.ok) {
    return { ok: false, message: digestCheck.message, exitCode: 2 };
  }
  const read = (path: string): Promise<string | null> =>
    input.trustedRef === null ? input.readWorking(path) : input.readAtRef(input.trustedRef, path);
  const configRaw = await read(input.trustedRef === null ? input.configPath : 'usabl.config.json');
  const docsRaw = await read('usabl.docs.json');
  // The judge runs on this config and never calls the loader, so it applies the loader's rule for
  // an empty uiFileGlobs list here, with the docs manifest read from the same trusted ref.
  const trustedConfig = input.trustedRef === null ? null : parseTrusted(configRaw, input.log);
  const refusal = trustedConfig === null ? null : uiFileGlobsRefusal(trustedConfig, docsRaw, 'usabl.config.json');
  if (refusal !== null) {
    // The config comes from the trusted ref, so a pull request that fixes the list is still
    // refused. Say so, or the author reads the exit code as a fix that did not work.
    const whenFixed =
      'The CI judge reads this config from the trusted ref, which is the base branch in the workflow usabl install writes, ' +
      'so a fix to uiFileGlobs takes effect once it is merged there.';
    return { ok: false, message: `${refusal} ${whenFixed}`, exitCode: 4 };
  }
  const origins = allowedOriginsFrom(configRaw, docsRaw);
  if (origins.length === 0) {
    input.log(
      'usabl: the isolated browser has no trusted origin to allow, so every request will be blocked and every screen will be a coverage gap\n',
    );
  }

  let blocked = 0;
  const loggedOrigins = new Set<string>();
  const isolation: BrowserIsolation = {
    allowedOrigins: new Set(origins),
    onBlocked: (url) => {
      blocked += 1;
      const origin = blockedOriginLabel(url);
      if (!loggedOrigins.has(origin)) {
        loggedOrigins.add(origin);
        input.log(`usabl: the isolated browser blocked a request to ${origin}\n`);
      }
    },
  };
  return {
    ok: true,
    isolation,
    config: trustedConfig,
    finish: (result) => ({
      ...result,
      judge: { isolatedBrowser: true, blockedRequests: blocked, buildDigest: digestCheck.judge.buildDigest },
    }),
  };
}

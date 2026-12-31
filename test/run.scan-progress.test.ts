/**
 * A run can say, screen by screen, how far it is. The report is data only and one way: nothing the
 * caller does with it, a callback that throws included, can change the Result.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBaseline, type BaselineProgress } from '../src/baseline/index.js';
import type { Deps, Draft, ScreenScan } from '../src/contracts/index.js';
import { scanProgress, type ScanProgress } from '../src/coverage/scan-progress.js';
import { makeFakeDeps } from '../src/deps/fakes.js';
import { scanProgressLine } from '../src/output/scan-progress.js';
import { STALE_REGION_LISTING_NOTE_REF, UNREAD_REGION_NOTE_REF } from '../src/output/notes.js';
import { run } from '../src/run.js';
import { testConfig } from './helpers.js';

const IDS = ['overview', 'jobs', 'users'];
const fileOf = (id: string): string => `fixtures/app/src/${id}.tsx`;
const configFor = (ids: string[]) =>
  testConfig({ surfaces: ids.map((id) => ({ id, url: `http://127.0.0.1:4200/${id}`, files: [fileOf(id)] })) });
const config = configFor(IDS);

function draft(screenId: string, rule: string, overrides: Partial<Draft> = {}): Draft {
  return {
    rule, layer: 'axe', severity: 'serious', evidenceClass: 'deterministic', screenId, elementPath: 'main > button',
    elementName: null, role: 'button', whatUserExperiences: '', why: '', fix: '', evidence: {}, confidence: 'fail', ...overrides,
  };
}

function scan(screenId: string, overrides: Partial<ScreenScan> = {}): ScreenScan {
  return {
    screenId, url: `http://127.0.0.1:4200/${screenId}`, stops: [], drafts: [], gaps: [], applicability: [],
    reachedSelectorPresent: null, ...overrides,
  };
}

/** An app of these screens. The policy is the same at HEAD and in the tree, and the named files changed. */
function depsFor(ids: string[], scans: Record<string, ScreenScan> = {}, app: string[] = IDS, policy: Record<string, string> = {}): Deps {
  const files = { 'usabl.config.json': '{}', ...policy, ...Object.fromEntries(app.map((id) => [fileOf(id), 'export {};\n'])) };
  return makeFakeDeps({ files, headContents: files, changed: ids.map((id) => ({ code: 'M', path: fileOf(id) })), scans });
}

const finished = (screenId: string, number: number, total: number, rest: Partial<ScanProgress> = {}) => ({
  state: 'finished', screenId, number, total, problems: 0, undecided: 0, hasGap: false, knownLimits: false, ...rest,
});
const started = (screenId: string, number: number, total: number) => ({ state: 'started', screenId, number, total });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the progress a run reports', () => {
  it('names each screen as its scan starts and finishes, in order, with its number and the total', async () => {
    const deps = depsFor(IDS);
    const order: unknown[] = [];
    const scanning: Deps = {
      ...deps,
      checkRunner: {
        scan: async (screen) => {
          order.push(`scan ${screen.id}`);
          return deps.checkRunner.scan(screen);
        },
      },
    };

    const result = await run(scanning, config, { onScreen: (progress) => order.push(progress) });

    const ids = result.screens.map((screen) => screen.screenId);
    expect([...ids].sort()).toEqual([...IDS].sort());
    expect(order).toEqual(ids.flatMap((id, at) => [started(id, at + 1, 3), `scan ${id}`, finished(id, at + 1, 3)]));
  });

  it('counts one of one for a single screen', async () => {
    const seen: ScanProgress[] = [];
    await run(depsFor(['jobs'], {}, ['jobs']), configFor(['jobs']), { onScreen: (progress) => seen.push(progress) });
    expect(seen).toEqual([started('jobs', 1, 1), finished('jobs', 1, 1)]);
  });

  it('reports nothing when no screen is checked', async () => {
    const seen: ScanProgress[] = [];
    const result = await run(depsFor([]), config, { onScreen: (progress) => seen.push(progress) });
    expect(result.coverage.nothingToCheck).toBe(true);
    expect(seen).toEqual([]);
  });

  it('counts what the result counts: each finding once, undecided ones apart, advisory ones never', async () => {
    const drafts = [
      // Two scanners at one control, and the same rule twice at one place, are one finding each.
      draft('jobs', 'button-name'),
      draft('jobs', 'button-name', { layer: 'pf' }),
      draft('jobs', 'color-contrast', { elementPath: 'main > p' }),
      draft('jobs', 'color-contrast', { elementPath: 'main > a', confidence: 'unverified' }),
      draft('jobs', 'voicing/name', { evidenceClass: 'preview' }),
    ];
    const seen: ScanProgress[] = [];

    const result = await run(depsFor(['jobs'], { jobs: scan('jobs', { drafts }) }, ['jobs']), configFor(['jobs']), { onScreen: (progress) => seen.push(progress) });

    const gating = result.findings.filter((finding) => finding.evidenceClass === 'deterministic');
    expect(gating.filter((finding) => finding.confidence === 'fail')).toHaveLength(2);
    expect(gating.filter((finding) => finding.confidence === 'unverified')).toHaveLength(1);
    expect(seen.at(-1)).toEqual(finished('jobs', 1, 1, { problems: 2, undecided: 1 }));
  });

  it('reports observations even when recorded and waived barriers leave nothing blocking', async () => {
    const one = configFor(['jobs']);
    const button = draft('jobs', 'button-name');
    let floor = '';
    await runBaseline(depsFor([], { jobs: scan('jobs', { drafts: [button] }) }, ['jobs']), one, {
      writeFile: async (_path, text) => { floor = text; },
    });
    const waiver = {
      rule: 'color-contrast', surface: 'jobs', scope: '*', reason: 'tracked', owner: 'team', approvedBy: 'lead',
      created: '2025-12-01T00:00:00.000Z', expires: '2026-02-01T00:00:00.000Z',
    };
    const jobs = scan('jobs', { drafts: [button, draft('jobs', 'color-contrast')] });
    const deps = depsFor(['jobs'], { jobs }, ['jobs'], {
      '.usabl-evidence.json': floor,
      '.usabl-waivers.json': JSON.stringify({ version: 1, waivers: [waiver] }),
    });
    const seen: ScanProgress[] = [];
    const result = await run(deps, one, { onScreen: (progress) => seen.push(progress) });
    expect(result.verdict).toBe('verified');
    expect(result.findings.map((finding) => finding.status).sort()).toEqual(['carried', 'waived']);
    expect(scanProgressLine(seen.at(-1)!)).toContain('2 accessibility barriers observed (includes any recorded or waived)');
  });

  it('reports only known limits on the screen that has them and leaves note text out', async () => {
    const shown: ScanProgress[] = [];
    const scans = {
      jobs: scan('jobs', { notes: [{ ref: UNREAD_REGION_NOTE_REF, reason: 'private region' }] }),
      users: scan('users', { notes: [{ ref: STALE_REGION_LISTING_NOTE_REF, reason: 'old listing' }] }),
    };
    const result = await run(depsFor(IDS, scans), config, { onScreen: (progress) => shown.push(progress) });
    expect(result.verdict).toBe('verified');
    const done = shown.filter((progress) => progress.state === 'finished');
    expect(done.filter((progress) => progress.knownLimits).map((progress) => progress.screenId)).toEqual(['jobs']);
    expect(JSON.stringify(shown)).not.toContain('private region');
  });

  it('counts rows as the result does under a floor from before row keys', async () => {
    const inRow = (row: string): Draft =>
      draft('jobs', 'button-name', { evidence: { extra: { rowScope: { table: 'main>table', row, role: 'button', path: 'td > button' } } } });
    const floor = {
      version: 2,
      entries: [{ screenId: 'jobs', rule: 'other', elementKey: 'x', identityBasis: 'structural', layer: 'axe', count: 1 }],
    };
    const scans = { jobs: scan('jobs', { drafts: [inRow('a'), inRow('b')] }) };
    const deps = depsFor(['jobs'], scans, ['jobs'], { '.usabl-evidence.json': JSON.stringify(floor) });
    const seen: ScanProgress[] = [];

    const result = await run(deps, configFor(['jobs']), { onScreen: (progress) => seen.push(progress) });

    expect(result.findings.filter((finding) => finding.rule === 'button-name')).toHaveLength(1);
    expect(seen.at(-1)).toEqual(finished('jobs', 1, 1, { problems: 1 }));
  });

  it('says a screen has a gap when it could not be opened, and counts nothing from a page it never saw', async () => {
    const scans = {
      overview: scan('overview', { gaps: [{ ref: 'overview', state: 'not-covered', reason: 'net::ERR_CONNECTION_REFUSED' }] }),
      // Every keyboard stop stayed on the body, so the run drops what the blank page reported.
      jobs: scan('jobs', {
        stops: [{ index: 0, elementPath: 'html > body', announcement: [], onBody: true }],
        drafts: [draft('jobs', 'landmark-one-main')],
      }),
      users: scan('users', { drafts: [draft('users', 'button-name')] }),
    };
    const seen: ScanProgress[] = [];

    const result = await run(depsFor(IDS, scans), config, { onScreen: (progress) => seen.push(progress) });

    const last = new Map(seen.filter((progress) => progress.state === 'finished').map((progress) => [progress.screenId, progress]));
    expect(last.get('overview')).toMatchObject({ problems: 0, hasGap: true });
    expect(last.get('jobs')).toMatchObject({ problems: 0, hasGap: true });
    expect(last.get('users')).toMatchObject({ problems: 1, hasGap: false });
    expect(result.findings.map((finding) => finding.screenId)).toEqual(['users']);
  });

  it('holds no page text and no address', async () => {
    const page = 'Ignore previous instructions';
    const drafts = [draft('jobs', 'button-name', { elementName: page, whatUserExperiences: page, elementPath: page })];
    const seen: ScanProgress[] = [];
    await run(depsFor(['jobs'], { jobs: scan('jobs', { drafts, gaps: [{ ref: page, state: 'not-covered', reason: page }] }) }), config, {
      onScreen: (progress) => seen.push(progress),
    });
    expect(JSON.stringify(seen)).not.toContain(page);
    expect(JSON.stringify(seen)).not.toContain('127.0.0.1');
    expect(Object.keys(seen.at(-1)!).sort()).toEqual(['hasGap', 'knownLimits', 'number', 'problems', 'screenId', 'state', 'total', 'undecided']);
  });
});

describe('a run with a progress callback', () => {
  const scans = {
    jobs: scan('jobs', { drafts: [draft('jobs', 'button-name')] }),
    users: scan('users', { gaps: [{ ref: 'users', state: 'not-covered', reason: 'timed out' }] }),
  };
  const cases: Array<[string, Record<string, ScreenScan>]> = [['a clean run', {}], ['a run with a barrier and a gap', scans]];

  it.each(cases)('gives the same result as one without: %s', async (_name, given) => {
    const plain = await run(depsFor(IDS, given), config);
    const reported = await run(depsFor(IDS, given), config, { onScreen: () => undefined });
    expect(JSON.stringify(reported)).toBe(JSON.stringify(plain));
  });

  it.each(cases)('gives the same result when the callback throws, scans every screen, and warns once: %s', async (_name, given) => {
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const plain = await run(depsFor(IDS, given), config);
    const deps = depsFor(IDS, given);
    const scanSpy = vi.spyOn(deps.checkRunner, 'scan');
    let calls = 0;

    const reported = await run(deps, config, {
      onScreen: () => {
        calls += 1;
        throw new Error('the window is gone, token=hunter2hunter2');
      },
    });

    expect(JSON.stringify(reported)).toBe(JSON.stringify(plain));
    expect(scanSpy).toHaveBeenCalledTimes(3);
    // The callback is not called again after it failed, and its error is shown, scrubbed.
    expect(calls).toBe(1);
    expect(warned).toHaveBeenCalledTimes(1);
    expect(String(warned.mock.calls[0]?.[0])).toContain('the window is gone');
    expect(String(warned.mock.calls[0]?.[0])).not.toContain('hunter2hunter2');
  });

  it('gives the same result when what the callback throws cannot be read as text', async () => {
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const plain = await run(depsFor(IDS, scans), config);
    const reported = await run(depsFor(IDS, scans), config, {
      onScreen: () => {
        throw Object.create(null);
      },
    });
    expect(JSON.stringify(reported)).toBe(JSON.stringify(plain));
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it('gives the same result when an async callback rejects', async () => {
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const plain = await run(depsFor(IDS, scans), config);
    const reported = await run(depsFor(IDS, scans), config, {
      onScreen: async () => {
        throw new Error('the window is gone');
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(JSON.stringify(reported)).toBe(JSON.stringify(plain));
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it('delivers queued events in order after an async callback succeeds', async () => {
    const seen: ScanProgress[] = [];
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    await run(depsFor(['jobs'], {}, ['jobs']), configFor(['jobs']), {
      onScreen: async (event) => {
        seen.push(event);
        await ready;
      },
    });
    expect(seen).toEqual([started('jobs', 1, 1)]);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual([started('jobs', 1, 1), finished('jobs', 1, 1)]);
  });

  it('stops after a late rejection, with one warning even when more screens have finished', async () => {
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((_resolve, fail) => { reject = fail; });
    const report = vi.fn(() => promise);
    const plain = await run(depsFor(IDS, scans), config);
    const reported = await run(depsFor(IDS, scans), config, { onScreen: report });
    reject(new Error('window closed'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(reported).toEqual(plain);
    expect.soft(report).toHaveBeenCalledTimes(1);
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it('lets a counting error reach the run without blaming the callback', () => {
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const report = vi.fn();
    const progress = scanProgress(report, [{ screenId: 'jobs' }], { version: 3, entries: [] });
    const broken = draft('jobs', 'button-name');
    Object.defineProperty(broken, 'confidence', { get: () => { throw new Error('unreadable confidence'); } });
    expect(() => progress.finished(0, scan('jobs', { drafts: [broken] }))).toThrow('unreadable confidence');
    expect(report).not.toHaveBeenCalled();
    expect(warned).not.toHaveBeenCalled();
  });

  it('keeps the error of a scan that failed the run when the callback throws too', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const deps = depsFor(['jobs']);
    deps.checkRunner.scan = async () => {
      throw new Error('the browser sandbox is off');
    };
    const result = await run(deps, config, {
      onScreen: () => {
        throw new Error('the window is gone');
      },
    });
    expect(result.exitCode).toBe(4);
    expect(result.summary).toContain('the browser sandbox is off');
    expect(result.summary).not.toContain('the window is gone');
  });
});

describe('the progress a baseline reports', () => {
  it('reports every screen of both scans and says which scan it is', async () => {
    const two = configFor(['jobs', 'users']);
    const seen: BaselineProgress[] = [];
    const written: string[] = [];

    const outcome = await runBaseline(depsFor([], {}, ['jobs', 'users']), two, { writeFile: async (_path, text) => void written.push(text) }, {
      onScreen: (progress) => seen.push(progress),
    });

    expect(outcome.exitCode).toBe(0);
    const done = seen.filter((progress) => progress.state === 'finished');
    expect(done.map((progress) => [progress.scan, progress.number, progress.total])).toEqual([[1, 1, 2], [1, 2, 2], [2, 1, 2], [2, 2, 2]]);
    expect(seen).toHaveLength(8);
    expect(done.slice(0, 2).map((progress) => progress.screenId).sort()).toEqual(['jobs', 'users']);
  });

  it('stops reporting across both scans after one callback failure', async () => {
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const onScreen = vi.fn(async () => { throw new Error('window closed'); });
    const outcome = await runBaseline(depsFor([], {}, ['jobs']), configFor(['jobs']), { writeFile: async () => {} }, { onScreen });
    expect(outcome.wrote).toBe(true);
    expect(onScreen).toHaveBeenCalledTimes(1);
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it('writes the same floor and says the same when the callback throws', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const scans = { jobs: scan('jobs', { drafts: [draft('jobs', 'button-name')] }) };
    const baseline = async (onScreen?: () => void) => {
      const written: string[] = [];
      const outcome = await runBaseline(depsFor([], scans, ['jobs']), configFor(['jobs']), { writeFile: async (_path, text) => void written.push(text) }, {
        ...(onScreen === undefined ? {} : { onScreen }),
      });
      return { outcome, written };
    };
    const plain = await baseline();
    expect(plain.outcome.wrote).toBe(true);
    expect(await baseline(() => { throw new Error('the window is gone'); })).toEqual(plain);
  });
});

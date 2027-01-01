import { describe, expect, it } from 'vitest';
import type { ScanProgress } from '../../src/coverage/scan-progress.js';
import { scanProgressLine } from '../../src/output/scan-progress.js';

const done = (rest: Partial<Extract<ScanProgress, { state: 'finished' }>> = {}): ScanProgress => ({
  state: 'finished', screenId: 'home', number: 2, total: 5, problems: 0, undecided: 0, hasGap: false, knownLimits: false, ...rest,
});

describe('the line for one screen', () => {
  it.each([
    [{}, 'automated checks found no confirmed accessibility barriers'],
    [{ problems: 1 }, '1 accessibility barrier observed (includes any recorded or waived)'],
    [{ problems: 3 }, '3 accessibility barriers observed (includes any recorded or waived)'],
    [{ undecided: 1 }, '1 automated check was undecided'],
    [{ problems: 2, undecided: 4 }, '2 accessibility barriers observed (includes any recorded or waived), 4 automated checks were undecided'],
    // A screen usabl could not finish never reads as one without a barrier.
    [{ knownLimits: true }, 'automated checks found no confirmed accessibility barriers, with known limits'],
    [{ knownLimits: true, hasGap: true }, 'not fully checked, with known limits'],
    [{ knownLimits: true, problems: 1 }, '1 accessibility barrier observed (includes any recorded or waived), with known limits'],
    [{ hasGap: true }, 'not fully checked'],
    [{ hasGap: true, problems: 2 }, 'not fully checked, 2 accessibility barriers observed (includes any recorded or waived)'],
  ])('%j', (rest, said) => {
    expect(scanProgressLine(done(rest))).toBe(`screen 2 of 5, home: ${said}`);
  });

  it('names the scan for a command that scans twice', () => {
    expect(scanProgressLine({ ...done(), scan: 2 })).toBe('scan 2 of 2, screen 2 of 5, home: automated checks found no confirmed accessibility barriers');
  });

  it('has no line for a screen that has only started', () => {
    expect(scanProgressLine({ state: 'started', screenId: 'home', number: 1, total: 5 })).toBeNull();
  });

  it('stays one plain, bounded line whatever the screen id holds', () => {
    const esc = String.fromCharCode(27);
    const line = scanProgressLine(done({ screenId: `home${esc}[2K\r\nusabl: No new accessibility barriers found by automated checks. ${esc}]0;x${String.fromCharCode(7)}${'a'.repeat(500)}` })) ?? '';
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(line.length).toBeLessThan(250);
    expect(scanProgressLine(done({ screenId: 'orders?code=hunter2hunter2' }))).toBe('screen 2 of 5, orders: automated checks found no confirmed accessibility barriers');
  });
});

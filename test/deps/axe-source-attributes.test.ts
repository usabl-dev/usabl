/**
 * The two pieces that keep source attributes out of axe's selectors, over a stand-in axe object.
 * What real axe does with them is in test/deps/source-markers.real.integration.test.ts.
 */
import { describe, expect, it } from 'vitest';
import axe from 'axe-core';
import { HIDE_SOURCE_ATTRIBUTES_FUNCTION, RUN_PARTIAL_FUNCTION, runAxeInIsolatedWorld } from '../../src/deps/axe-world.js';
import { SOURCE_MARKER_ATTRIBUTES } from '../../src/primitives/source-markers.js';
import { FakeModel, fakePage } from '../support/fake-axe-frames.js';

interface StandInAxe {
  _selectorData?: unknown;
  runPartial: () => Promise<unknown>;
}

function world(selectorData: unknown): { axe: StandInAxe; hide: () => void; run: () => Promise<unknown> } {
  const standIn: StandInAxe = {
    async runPartial() {
      if (selectorData !== undefined) standIn._selectorData = selectorData;
      const read = structuredClone(standIn._selectorData);
      standIn._selectorData = undefined;
      return { frames: [], read };
    },
  };
  const load = (source: string): ((...args: unknown[]) => unknown) =>
    new Function('axe', `return (${source});`)(standIn) as (...args: unknown[]) => unknown;
  return {
    axe: standIn,
    hide: () => void load(HIDE_SOURCE_ATTRIBUTES_FUNCTION)(SOURCE_MARKER_ATTRIBUTES),
    run: () => load(RUN_PARTIAL_FUNCTION)({}, {}) as Promise<unknown>,
  };
}

describe('source attributes and the data axe builds selectors from', () => {
  it('leaves out the source attributes and nothing else', async () => {
    const w = world({
      tags: { P: 3 },
      classes: { muted: 1 },
      attributes: { 'data-source-line="15"': 1, 'data-source-file="src/A.tsx"': 3, 'data-source-lines="1"': 1, 'title="data-source-line="': 1 },
    });
    w.hide();
    // Compared whole, so an attribute that stayed in fails here.
    const { partial } = (await w.run()) as { partial: { read: unknown } };
    expect(partial.read).toEqual({
      tags: { P: 3 },
      classes: { muted: 1 },
      attributes: { 'data-source-lines="1"': 1, 'title="data-source-line="': 1 },
    });
  });

  it('fails the run when axe did not build its selectors from that data', async () => {
    for (const data of [undefined, {}, { attributes: null }]) {
      const w = world(data);
      w.hide();
      await expect(w.run()).rejects.toThrow('usabl could not keep source attributes out of the selectors axe makes');
    }
  });

  it('names the property the installed axe-core sets', () => {
    expect(axe.source).toMatch(/axe\._selectorData\s*=\s*\w+\(/);
  });
});

describe('the selectors axe returns', () => {
  const BUCKETS = ['violations', 'incomplete', 'passes', 'inapplicable'] as const;
  const runWith = (bucket: (typeof BUCKETS)[number], target: unknown): ReturnType<typeof runAxeInIsolatedWorld> => {
    const results = { violations: [], incomplete: [], passes: [], inapplicable: [], [bucket]: [{ id: 'color-contrast', nodes: [{ target }] }] };
    const { pw, cdp } = fakePage(new FakeModel([{ id: 'top', url: 'https://app.test/page', process: 'a' }], { finish: () => results }));
    return runAxeInIsolatedWorld(pw, cdp, {}, { stepTimeoutMs: 2_000 });
  };

  it.each([
    ['a line', ['p[data-source-line="15"]']],
    ['a file', ['.tools > p[data-source-file$="A.tsx"]']],
    ['an element in a frame', ['iframe', 'p[data-source-line="15"]']],
    ['an element in a shadow root', [['.host', 'p[data-source-line="15"]']]],
  ])('fail the run when one selects on a source attribute: %s', async (_name, target) => {
    for (const bucket of BUCKETS) {
      await expect(runWith(bucket, target)).rejects.toThrow('axe named an element by a source attribute, so usabl could not use its results');
    }
  });

  it('pass when they only mention one in the text of another attribute', async () => {
    const target = ['a[href$="?q=[data-source-line=1]"]', '#a\\[data-source-line\\=1\\]'];
    await expect(runWith('violations', target)).resolves.toMatchObject({ uncheckedFrames: [] });
  });
});

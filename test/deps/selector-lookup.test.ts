import type { CDPSession } from 'playwright';
import { describe, expect, it } from 'vitest';
import { backendNodeIdForSelector } from '../../src/deps/real.js';

// A scripted CDP session: it answers each command from a table, throws for a command whose answer
// is an Error, and records every command it was sent.
function scriptedCdp(answers: Record<string, unknown>): { cdp: CDPSession; sent: Array<[string, unknown]> } {
  const sent: Array<[string, unknown]> = [];
  const cdp = {
    send: async (method: string, params: unknown) => {
      sent.push([method, params]);
      const answer = answers[method];
      if (answer instanceof Error) {
        throw answer;
      }
      return answer ?? {};
    },
  } as unknown as CDPSession;
  return { cdp, sent };
}

const FOUND = {
  'DOM.getDocument': { root: { nodeId: 1 } },
  'DOM.querySelector': { nodeId: 9 },
  'DOM.describeNode': { node: { backendNodeId: 42 } },
};

describe('backendNodeIdForSelector', () => {
  it('asks for the document root and its direct children, never the whole tree', async () => {
    const { cdp, sent } = scriptedCdp(FOUND);
    await backendNodeIdForSelector(cdp, '#save');
    expect(sent.filter(([method]) => method === 'DOM.getDocument').map(([, params]) => params)).toEqual([{ depth: 1 }]);
  });

  it('queries from the fresh root and describes the node it found', async () => {
    const { cdp, sent } = scriptedCdp(FOUND);
    expect(await backendNodeIdForSelector(cdp, '#save')).toBe(42);
    expect(sent.map(([method]) => method)).toEqual(['DOM.getDocument', 'DOM.querySelector', 'DOM.describeNode']);
    expect(sent[1]?.[1]).toEqual({ nodeId: 1, selector: '#save' });
    expect(sent[2]?.[1]).toEqual({ nodeId: 9 });
  });

  it('fetches the root again on every lookup, so no node id is kept between lookups', async () => {
    const { cdp, sent } = scriptedCdp(FOUND);
    await backendNodeIdForSelector(cdp, '#save');
    await backendNodeIdForSelector(cdp, '#cancel');
    expect(sent.filter(([method]) => method === 'DOM.getDocument')).toHaveLength(2);
  });

  it('returns null when the document has no root node id', async () => {
    const { cdp, sent } = scriptedCdp({ ...FOUND, 'DOM.getDocument': { root: {} } });
    expect(await backendNodeIdForSelector(cdp, '#save')).toBeNull();
    expect(sent.map(([method]) => method)).toEqual(['DOM.getDocument']);
  });

  it('returns null when the selector matches nothing', async () => {
    const { cdp } = scriptedCdp({ ...FOUND, 'DOM.querySelector': { nodeId: 0 } });
    expect(await backendNodeIdForSelector(cdp, '#nope')).toBeNull();
  });

  it('throws when the browser refuses the selector', async () => {
    const { cdp } = scriptedCdp({ ...FOUND, 'DOM.querySelector': new Error('DOM Error while querying') });
    await expect(backendNodeIdForSelector(cdp, '>>')).rejects.toThrow('DOM Error while querying');
  });
});

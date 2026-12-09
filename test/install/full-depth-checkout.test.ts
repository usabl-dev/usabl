/**
 * The generated workflows check out the app with its full history wherever usabl reads the debt
 * history. In a shallow clone with a usabl/history branch, git cannot list every commit of main, so
 * usabl cannot tell which history records apply, and the check ends as a coverage gap. A generated
 * workflow that checked out with a short depth would make every pull request that shows accepted
 * debt a gap, so this pins fetch-depth 0 on those checkouts.
 */
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { gateWorkflowFor } from '../../src/install/ci.js';
import { historyWorkflow } from '../../src/install/history-ci.js';

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Workflow {
  jobs: Record<string, { steps?: Step[] }>;
}

function jobsOf(text: string): Record<string, Step[]> {
  const parsed = load(text) as Workflow;
  return Object.fromEntries(Object.entries(parsed.jobs).map(([id, job]) => [id, job.steps ?? []]));
}

// A job reads the debt history when it runs the engine's check, the scan or append that writes a
// record of main, or usabl debt.
function readsHistory(steps: readonly Step[]): boolean {
  return steps.some((step) => /dist\/cli\.js"? (check|history|debt)\b/u.test(step.run ?? ''));
}

// The app checkouts of a job: every checkout but the engine's own repository.
function appCheckouts(steps: readonly Step[]): Step[] {
  return steps.filter((step) => (step.uses ?? '').startsWith('actions/checkout@') && step.with?.['repository'] === undefined);
}

const BASE_FETCH_STEP = 'Fetch the trusted base commit when absent';

const WORKFLOWS: Array<[string, string]> = [
  ['the gate workflow', gateWorkflowFor('main')],
  ['the gate workflow with submodules', gateWorkflowFor('main', true)],
  ['the history workflow', historyWorkflow('main')],
  ['the history workflow with submodules', historyWorkflow('main', true)],
];

describe('the generated workflows check out the full history where usabl reads the debt history', () => {
  for (const [name, text] of WORKFLOWS) {
    it(name, () => {
      const jobs = Object.entries(jobsOf(text)).filter(([, steps]) => readsHistory(steps));
      expect(jobs.length).toBeGreaterThan(0);
      for (const [id, steps] of jobs) {
        const checkouts = appCheckouts(steps);
        expect(checkouts.length, id).toBeGreaterThan(0);
        for (const checkout of checkouts) {
          expect(checkout.with?.['fetch-depth'], `${id}: ${checkout.name ?? 'checkout'}`).toBe(0);
          expect(checkout.with?.['filter'], `${id}: ${checkout.name ?? 'checkout'}`).toBeUndefined();
        }
        for (const step of steps) {
          // No step makes the clone shallow after the checkout, but one. The judge fetches the base
          // commit with depth 1 only when the full clone does not hold it, as when the base branch
          // was rewritten after the event. That fetch makes the clone shallow, so such a run ends
          // as the shallow clone gap rather than read a cut history as complete.
          const run = step.run ?? '';
          if (step.name === BASE_FETCH_STEP) {
            expect(run, `${id}: ${BASE_FETCH_STEP}`).toMatch(/if ! git cat-file -e "\$\{BASE_SHA\}\^\{commit\}"[^\n]*\n\s*git fetch --no-tags --depth=1 origin "\$\{BASE_SHA\}"/u);
            continue;
          }
          expect(run, `${id}: ${step.name ?? 'step'}`).not.toMatch(/--depth\b|--shallow-|--deepen\b/u);
        }
      }
    });
  }

  it('names the judge job and the history scan job among them', () => {
    const gate = Object.entries(jobsOf(gateWorkflowFor('main'))).filter(([, steps]) => readsHistory(steps)).map(([id]) => id);
    const history = Object.entries(jobsOf(historyWorkflow('main'))).filter(([, steps]) => readsHistory(steps)).map(([id]) => id);
    expect(gate).toContain('usabl-scan');
    expect(history.length).toBeGreaterThanOrEqual(2);
  });
});

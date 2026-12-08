import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { expect, it } from 'vitest';

it('removes the checkout credential before running CI steps', () => {
  const workflow = load(readFileSync('.github/workflows/usabl.yml', 'utf8')) as {
    jobs: Record<string, { steps: { uses?: string; with?: Record<string, unknown> }[] }>;
  };
  for (const [job, { steps }] of Object.entries(workflow.jobs)) {
    for (const step of steps.filter(step => step.uses?.startsWith('actions/checkout@'))) {
      expect(step.with?.['persist-credentials'], job).toBe(false);
    }
  }
});

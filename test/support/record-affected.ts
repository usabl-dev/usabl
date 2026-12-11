import type { run } from '../../src/run.js';

/** Record which screens the real engine linked to the change in a CLI or Stop hook test. */
export function recordAffected(engine: typeof run, affected: string[]): typeof run {
  return async (...args) => {
    const result = await engine(...args);
    affected.push(...result.coverage.affected.map(screen => screen.screenId));
    return result;
  };
}

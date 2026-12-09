/**
 * The calibration corpus: every class has a page that should fail, and the focus-name page that
 * should fail can fail, because the words it asks for are on the page but not tied to the control.
 */
import { describe, expect, it } from 'vitest';
import { CALIBRATION_CORPUS, CALIBRATION_CORPUS_VERSION, corpusClasses, fixturePage } from '../../../src/measure/calibration/corpus.js';

describe('the calibration corpus', () => {
  it('has a should-fail case in every class', () => {
    for (const cls of corpusClasses()) {
      const cases = CALIBRATION_CORPUS.flatMap((fixture) => fixture.cases.filter((entry) => entry.class === cls));
      expect(cases.some((entry) => !entry.pageShouldSatisfy), cls).toBe(true);
    }
  });

  it('puts "Open menu" on page f14 as visible text that is not the icon button\'s name', () => {
    const f14 = CALIBRATION_CORPUS.find((fixture) => fixture.id === 'f14-icon-button-noname');
    expect(f14).toBeDefined();
    if (f14 === undefined) return;
    const page = fixturePage(f14);
    // The words are on the page, outside the button, with nothing that ties them to it.
    expect(page).toMatch(/<\/button>\s*<span>Open menu<\/span>/);
    expect(page).not.toMatch(/aria-label|aria-labelledby|<label/);
    const nameCase = f14.cases.find((entry) => entry.class === 'focus-name');
    expect(nameCase).toMatchObject({ phrases: ['open menu'], pageShouldSatisfy: false });
  });

  it('names the corpus version that changed f14 from the spike page', () => {
    expect(CALIBRATION_CORPUS_VERSION).toBe(2);
  });
});

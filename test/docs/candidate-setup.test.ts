import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };

// The README and the homepage name the current version. The 0.3.0 release notes name 0.3.0 for good.
it.each([
  ['README.md', version],
  ['docs/index.html', version],
  ['docs/releases/v0.3.0.md', '0.3.0'],
])(
  '%s installs the matching browser and sets readiness before recording a baseline',
  (file, named) => {
    const text = readFileSync(file, 'utf8');
    const install = text.indexOf(`npm install --save-dev --save-exact usabl@${named}`);
    const browser = text.indexOf('npx usabl install --browser', install);
    const signal = text.indexOf('reachedWhen', browser);
    const baseline = text.indexOf('usabl baseline', browser);
    expect(install).toBeGreaterThan(-1);
    expect(browser).toBeGreaterThan(install);
    expect(signal).toBeGreaterThan(browser);
    expect(baseline).toBeGreaterThan(signal);
    expect(text).not.toContain('npx playwright install chromium');
  },
);

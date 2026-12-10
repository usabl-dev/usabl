/**
 * usabl init writes usabl.routes.json only when it reads at least one route from the router file.
 * When it reads none, it writes no sidecar, so "run usabl init to create it" sent a person round in
 * a loop. Doctor and drift now say how to map screens by hand in that case, and keep the init
 * advice where init does write the file.
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { collectDoctorReport, type DoctorDeps } from '../../src/doctor/index.js';
import { runRoutesDrift } from '../../src/drift/routes.js';
import { makeFakeDeps } from '../../src/deps/fakes.js';
import type { InstallFs } from '../../src/install/index.js';
import { matchGlob } from '../../src/primitives/match-glob.js';
import { testConfig } from '../helpers.js';

function readOnlyFs(files: Record<string, string>): InstallFs {
  return {
    readFile: async (path) => files[path] ?? null,
    glob: async (patterns) => Object.keys(files).filter((file) => patterns.some((pattern) => matchGlob(pattern, file))),
    writeFile: async () => {
      throw new Error('doctor must never write');
    },
  };
}

function doctorDeps(files: Record<string, string>): DoctorDeps {
  const fs = readOnlyFs(files);
  return {
    fs,
    gh: { getJson: async () => null },
    configPath: 'usabl.config.json',
    env: {},
    probePlaywrightChromium: async () => 'wired',
    probeChromiumSandbox: async () => 'available',
    readWorkflow: (path) => fs.readFile(path),
  };
}

// The guide section the advice names. The last test checks that it is there.
const MAP_SCREENS_GUIDE = 'See "Map screens by hand" in docs/guides/map-screens.md.';

const CONFIG = JSON.stringify(testConfig({ discovery: { routerFile: 'src/router.tsx', wideBlastGlobs: [] } }));
const ROUTER_WITH_ROUTES = `
  export const App = () => (
    <Routes>
      <Route path="/home" element={<Home />} />
    </Routes>
  );
`;
const ROUTER_WITHOUT_ROUTES = `export const App = () => <Layout />;`;

async function routesStep(files: Record<string, string>): Promise<string> {
  const reports = await collectDoctorReport(doctorDeps(files));
  const routes = reports.find((report) => report.id === 'routes');
  expect(routes?.state).toBe('missing');
  return routes?.nextStep ?? '';
}

describe('doctor, with no usabl.routes.json', () => {
  it('keeps the init advice when the router file gives routes, so init would write the file', async () => {
    const step = await routesStep({ 'usabl.config.json': CONFIG, 'src/router.tsx': ROUTER_WITH_ROUTES });
    expect(step).toBe('No usabl.routes.json. Run "usabl init" to create the route manifest.');
  });

  for (const [name, files] of [
    ['the router file gives no route', { 'usabl.config.json': CONFIG, 'src/router.tsx': ROUTER_WITHOUT_ROUTES }],
    ['the router file is not there', { 'usabl.config.json': CONFIG }],
  ] as const) {
    it(`says how to map screens by hand when ${name}, since init writes no sidecar then`, async () => {
      const step = await routesStep(files);
      expect(step).not.toContain('Run "usabl init" to create');
      expect(step).toContain('does not write usabl.routes.json');
      expect(step).toContain('"surfaces" in usabl.config.json');
      expect(step).toContain(MAP_SCREENS_GUIDE);
    });
  }

  it('gives both steps when there is no config yet, since usabl cannot tell which router init will read', async () => {
    const step = await routesStep({ 'src/router.tsx': ROUTER_WITH_ROUTES });
    expect(step).toContain('Run "usabl init" to create the route manifest.');
    expect(step).toContain(MAP_SCREENS_GUIDE);
  });
});

describe('drift routes, with no usabl.routes.json', () => {
  const fsOf = (files: Record<string, string>) => makeFakeDeps({ files }).fs;

  it('keeps the init advice when the router file gives routes', async () => {
    const outcome = await runRoutesDrift(fsOf({ 'src/router.tsx': ROUTER_WITH_ROUTES }), 'src/router.tsx');
    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toBe('usabl: usabl.routes.json not found. Run "usabl init" to create the sidecar.\n');
  });

  for (const [name, files] of [
    ['the router file gives no route', { 'src/router.tsx': ROUTER_WITHOUT_ROUTES }],
    ['the router file is not there', {}],
  ] as const) {
    it(`says how to map screens by hand when ${name}`, async () => {
      const outcome = await runRoutesDrift(fsOf(files), 'src/router.tsx');
      expect(outcome.exitCode).toBe(2);
      expect(outcome.stderr).not.toContain('Run "usabl init" to create');
      expect(outcome.stderr).toContain('does not write usabl.routes.json');
      expect(outcome.stderr).toContain(MAP_SCREENS_GUIDE);
    });
  }
});

describe('the guide the advice names', () => {
  it('has the section the advice points to', async () => {
    const match = /"([^"]+)" in (docs\/guides\/[\w.-]+\.md)/u.exec(MAP_SCREENS_GUIDE);
    expect(match).not.toBeNull();
    const guide = await readFile(match![2]!, 'utf8');
    expect(guide.split('\n')).toContain(`## ${match![1]}`);
  });
});

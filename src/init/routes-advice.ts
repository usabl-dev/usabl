/**
 * What to tell a person who has no usabl.routes.json. usabl init writes that file only when it
 * reads at least one route from the router file. When it reads none, it writes no sidecar, because
 * an empty one would list no screens, so "run usabl init" would not create it. Doctor and
 * drift routes use this to tell the two cases apart. It reads files only and decides no verdict.
 */
import type { FsGlob } from '../contracts/index.js';
import { parseDiscoveredManifest } from '../coverage/route-manifest.js';
import { isOutsideProject } from '../install/project-files.js';
import { parseUsablConfig } from '../intake/config.js';

// The guide section that explains how to map screens without the sidecar init drafts.
export const MAP_SCREENS_GUIDE = 'See "Map screens by hand" in docs/guides/map-screens.md.';

const BY_HAND =
  'Map each screen by hand: add a surface to "surfaces" in usabl.config.json with its id, url, and the files it ' +
  `renders, or write the routes into usabl.routes.json yourself. ${MAP_SCREENS_GUIDE}`;

const INIT_SKIPS =
  'usabl init does not write usabl.routes.json for this app, because it reads no route from the router file, ' +
  'so running it again will not create one.';

/**
 * Whether usabl init writes usabl.routes.json for this router file, read the way a run reads the
 * router: true when it gives at least one route, false when it gives none or is not there. Null
 * when usabl cannot tell, such as when the file cannot be read.
 */
export async function initWritesRoutes(fs: Pick<FsGlob, 'readFile' | 'glob'>, routerFile: string): Promise<boolean | null> {
  // The parser reads a router it cannot open as one that is not there. Doctor's reader refuses one
  // behind a link that leads out, which init would open, so that answer is unknown, never "none".
  let refused = false;
  const readFile = async (path: string): Promise<string | null> => {
    try {
      return await fs.readFile(path);
    } catch (error) {
      refused ||= isOutsideProject(error);
      throw error;
    }
  };
  try {
    const discovered = await parseDiscoveredManifest({ readFile, glob: (patterns) => fs.glob(patterns) }, routerFile);
    return refused ? null : discovered !== null && discovered.routes.length > 0;
  } catch {
    return null;
  }
}

/** The stderr line drift routes prints when usabl.routes.json is not there. */
export function missingSidecarForDrift(initWrites: boolean | null): string {
  if (initWrites !== false) return 'usabl: usabl.routes.json not found. Run "usabl init" to create the sidecar.\n';
  return (
    `usabl: usabl.routes.json not found. ${INIT_SKIPS} drift routes compares that file with the router file, so it ` +
    `has nothing to compare yet. ${BY_HAND}\n`
  );
}

/**
 * Doctor's next step when usabl.routes.json is not there. It reads the router file the config
 * names. With no config, or one that does not parse, usabl cannot tell which router init will
 * read, so it gives both steps.
 */
export async function missingRoutesStepForDoctor(fs: Pick<FsGlob, 'readFile' | 'glob'>, configPath: string): Promise<string> {
  let routerFile: string | null = null;
  try {
    const raw = await fs.readFile(configPath);
    routerFile = raw === null ? null : parseUsablConfig(raw).discovery.routerFile;
  } catch {
    routerFile = null;
  }
  const writes = routerFile === null ? null : await initWritesRoutes(fs, routerFile);
  if (writes === true) return 'No usabl.routes.json. Run "usabl init" to create the route manifest.';
  if (writes === false) return `No usabl.routes.json. ${INIT_SKIPS} ${BY_HAND}`;
  return (
    'No usabl.routes.json. Run "usabl init" to create the route manifest. If init reads no route from the router ' +
    `file, it does not write usabl.routes.json. Then ${BY_HAND.charAt(0).toLowerCase()}${BY_HAND.slice(1)}`
  );
}

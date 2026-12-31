// The handle carries no cookies. Only local scans without a trusted ref may use it.
// Check each destination against the approved addresses before following a redirect.
export interface LocalSignIn {
  origin: string;
  storageStatePath: string;
  approvedUrls: readonly string[];
}

export interface ScreenContentProof {
  screenId: string;
  url: string;
  // Unique to the main content of this screen and absent while it loads.
  selector: string;
  freshOpens: 2;
  content: 'confirmed' | 'confirmed-by-user';
}

// Recorded by the check that measured the control, even when it found no barrier.
export interface ControlMeasurement {
  screenId: string;
  marker: string;
  layer: string;
  rule: string;
  outcome: 'passed' | 'failed';
}

// Only a process started here has a live handle that can stop it.
export type AppProcessOwnership =
  | { owner: 'started-here'; stop: () => Promise<void> }
  | { owner: 'external'; cwd: string; command: readonly string[] }
  | { owner: 'unknown' };

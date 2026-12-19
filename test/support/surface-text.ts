/**
 * What three surfaces show for one draft: the terminal text of the CLI, the pull request comment,
 * and the inspector's projection. A test reads each finding field there to check that the words a
 * provider wrote reach a person whole.
 */
import type { Draft, Finding } from '../../src/contracts/index.js';
import { projectCli } from '../../src/surfaces/cli.js';
import { projectOverlay } from '../../src/surfaces/overlay-host.js';
import { projectPrComment } from '../../src/surfaces/pr-comment.js';
import { finding, resultWith } from '../surfaces/advisory-fixture.js';

export interface SurfaceText {
  cli: string;
  prComment: string;
  inspector: { whatUserExperiences: string; why: string; fix: string };
}

export function surfaceText(draft: Draft): SurfaceText {
  const one: Finding = finding({ ...draft, elementKey: `${draft.screenId}|${draft.rule}|structural:1`, identityBasis: 'structural', status: 'new' });
  const result = resultWith([one]);
  const shown = projectOverlay(result).findings[0];
  if (shown === undefined) throw new Error('the inspector shows no finding');
  return {
    cli: projectCli(result).text,
    prComment: projectPrComment(result),
    inspector: { whatUserExperiences: shown.whatUserExperiences, why: shown.why, fix: shown.fix },
  };
}

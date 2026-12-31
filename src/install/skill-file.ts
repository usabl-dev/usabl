/**
 * The plan and write code every assistant skill installer shares. usabl writes the same two
 * skills, usabl-check and usabl-fix, for more than one coding assistant. Each host keeps its own
 * paths and bytes, and this module holds the one contract they all follow, so a host cannot
 * drift from it.
 * Each skill is a whole-file draft, like the overlay generator: absent path, write the complete
 * file; identical file, no-op; known earlier draft, update; any other file, refuse. The paths are usabl-owned, but a
 * differing file may be an operator edit or an older engine version, and proving a lossless
 * merge of an arbitrary skill file from text alone is not something this generator claims.
 * A refusal that names the file and the manual step is safer than clobbering operator work.
 * It mirrors the install family contract: it writes a draft a human reviews, mints no verdict,
 * never calls the gate, and never reads a verdict.
 */
import type { InstallFs, InstallResult } from './index.js';
import { LEGACY_USABL_RUN, USABL_RUN } from './usabl-command.js';

export function previousFixText(draft: string): string {
  return draft
    .replace('If nothing blocks, quote the result and “Check by hand”, including known barriers and waivers.',
      'If the verdict is verified, there is nothing to fix. Say so and stop.')
    .replace('and read the result. Repeat until nothing blocks,',
      'and confirm the verdict moved toward verified. Repeat until it is verified,')
    .replace('Run the check again after a fix.',
      'Applying a fix here does not mark the work verified; re-running the check does.');
}

// A skill descriptor names one whole-file skill: where it lives, its canonical bytes, and a
// short human name used in report and refusal messages. The plan and write functions are
// parameterized by a descriptor so every skill shares one code path and one contract.
export interface SkillDescriptor {
  path: string;
  contents: string;
  humanName: string;
  // Bytes an earlier release wrote that ran the old npx form. Such a file is rewritten.
  legacyContents: readonly string[];
  // The 0.3.1 draft used the current command with earlier report wording.
  previousContents: string;
  // The command that installs this skill. A refusal names it as the manual step, so each host
  // points the operator at its own install flag.
  installCommand: string;
}

export type SkillPlan =
  | { action: 'write'; path: string; draft: string; humanName: string }
  | { action: 'rewrite' | 'report'; path: string; draft: string; humanName: string }
  | { action: 'already-wired'; path: string; humanName: string }
  | { action: 'refuse'; path: string; humanName: string };

export async function planSkill(fs: InstallFs, skill: SkillDescriptor): Promise<SkillPlan> {
  const existing = await fs.readFile(skill.path);
  if (existing === null) {
    // No skill file, so a full draft is safe to write.
    return { action: 'write', path: skill.path, draft: skill.contents, humanName: skill.humanName };
  }
  if (existing === skill.contents) {
    // Byte-identical to the canonical skill: nothing to do.
    return { action: 'already-wired', path: skill.path, humanName: skill.humanName };
  }
  if (existing === skill.previousContents) {
    return { action: 'report', path: skill.path, draft: skill.contents, humanName: skill.humanName };
  }
  if (skill.legacyContents.includes(existing)) {
    // This older skill ran the npx form.
    return { action: 'rewrite', path: skill.path, draft: skill.contents, humanName: skill.humanName };
  }
  // Present but different. It could be an operator edit or an older engine version; either
  // way, overwriting it would be lossy, so refuse and hand over the manual step instead.
  return { action: 'refuse', path: skill.path, humanName: skill.humanName };
}

function skillRefusalMessage(path: string, humanName: string, installCommand: string): string {
  return [
    `Refusing to overwrite ${path}: it exists but is not the canonical ${humanName} skill.`,
    `If it is an older ${humanName} skill, delete it and re-run "${installCommand}".`,
    'If you edited it on purpose, keep your version; usabl will not clobber it.',
  ].join('\n');
}

// The plan does not carry the install command, so the caller passes it. A refusal is the only
// outcome that names it.
export async function writeSkill(fs: InstallFs, plan: SkillPlan, installCommand: string): Promise<InstallResult> {
  if (plan.action === 'write') {
    await fs.writeFile(plan.path, plan.draft);
    return {
      exitCode: 0,
      action: 'written',
      path: plan.path,
      message: `Wrote ${plan.path} with the ${plan.humanName} skill. Review this draft before you merge it.`,
    };
  }
  if (plan.action === 'rewrite' || plan.action === 'report') {
    await fs.writeFile(plan.path, plan.draft);
    return {
      exitCode: 0,
      action: 'written',
      path: plan.path,
      message: plan.action === 'report'
        ? `Updated the 0.3.1 skill in ${plan.path} to include “Check by hand”. Review the diff before you merge it.`
        : `Rewrote ${plan.path}: the old ${plan.humanName} skill ran "${LEGACY_USABL_RUN}", which downloads a package when usabl is not installed. ` +
        `It now runs "${USABL_RUN}", which never downloads. Review the diff before you merge it.`,
    };
  }
  if (plan.action === 'already-wired') {
    return {
      exitCode: 0,
      action: 'already-wired',
      path: plan.path,
      message: `${plan.path} already holds the canonical ${plan.humanName} skill. No change.`,
    };
  }
  return {
    exitCode: 2,
    action: 'refused',
    path: plan.path,
    message: skillRefusalMessage(plan.path, plan.humanName, installCommand),
  };
}

// Install a host's skills in one pass and aggregate the per-skill results into one InstallResult.
// Each skill is planned and written on its own, so a refusal on one still lets the other be
// written or reported already-wired. The overall exit code is 2 if any skill refused, else 0.
// The message names which skills were written, which were already wired, and which were refused,
// so an operator sees the whole outcome, not just the first skill.
export async function installSkills(fs: InstallFs, skills: readonly SkillDescriptor[]): Promise<InstallResult> {
  const results: InstallResult[] = [];
  const rewritten: InstallResult[] = [];
  for (const skill of skills) {
    const plan = await planSkill(fs, skill);
    const result = await writeSkill(fs, plan, skill.installCommand);
    results.push(result);
    if (plan.action === 'rewrite' || plan.action === 'report') {
      rewritten.push(result);
    }
  }

  const written = results.filter((r) => r.action === 'written' && !rewritten.includes(r)).map((r) => r.path);
  const alreadyWired = results.filter((r) => r.action === 'already-wired').map((r) => r.path);
  const refused = results.filter((r) => r.action === 'refused');

  const lines: string[] = [];
  if (written.length > 0) {
    lines.push(`Wrote ${written.join(', ')}. Review these drafts before you merge them.`);
  }
  for (const r of rewritten) {
    lines.push(r.message);
  }
  if (alreadyWired.length > 0) {
    lines.push(`Already wired: ${alreadyWired.join(', ')}. No change.`);
  }
  for (const r of refused) {
    lines.push(r.message);
  }

  const anyRefused = refused.length > 0;
  return {
    exitCode: anyRefused ? 2 : 0,
    action: anyRefused ? 'refused' : written.length + rewritten.length > 0 ? 'written' : 'already-wired',
    // First skill path anchors the structured result, matching the family's single-path field.
    // With no skills there is no result, so it falls back to the first listed skill's path.
    path: results[0]?.path ?? skills[0]?.path ?? '',
    message: lines.join('\n'),
  };
}

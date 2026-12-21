/**
 * Parser coverage for the install family and the stop-hook command. install takes
 * exactly one target flag, and the exactly-one rule is enforced by installRefusal,
 * which is asserted to be load-bearing: removing it would let install run with zero
 * or several targets and half-wire the integration.
 */
import { describe, expect, it } from 'vitest';
import {
  INSTALL_TARGET_FLAGS,
  installRefusal,
  parseCliArgs,
} from '../../src/surfaces/cli.js';

describe('parseCliArgs install family', () => {
  it('accepts the stop-hook command', () => {
    expect(parseCliArgs(['stop-hook']).command).toBe('stop-hook');
  });

  it('treats browser installation as a single target and rejects mixed targets', () => {
    expect(parseCliArgs(['install', '--browser']).installTarget).toBe('browser');
    expect(installRefusal(parseCliArgs(['install', '--browser', '--ci']))?.exitCode).toBe(2);
  });

  it('parses each integration target flag', () => {
    expect(parseCliArgs(['install', '--overlay']).installTarget).toBe('overlay');
    expect(parseCliArgs(['install', '--claude']).installTarget).toBe('claude');
    expect(parseCliArgs(['install', '--claude-skill']).installTarget).toBe('claude-skill');
    expect(parseCliArgs(['install', '--cursor']).installTarget).toBe('cursor');
    expect(parseCliArgs(['install', '--codex']).installTarget).toBe('codex');
    expect(parseCliArgs(['install', '--codex-skill']).installTarget).toBe('codex-skill');
    expect(parseCliArgs(['install', '--ci']).installTarget).toBe('ci');
    expect(parseCliArgs(['install', '--docs-ci']).installTarget).toBe('docs-ci');
    expect(parseCliArgs(['install', '--branch-rule']).installTarget).toBe('branch-rule');
    expect(parseCliArgs(['install', '--overlay']).command).toBe('install');
  });

  it('treats --claude and --claude-skill as distinct targets, so naming both is ambiguous', () => {
    // The Stop hook (--claude) and the on-demand /usabl-check skill (--claude-skill) are two
    // separate Claude surfaces. Requesting both in one run is ambiguous, not a combined install.
    expect(parseCliArgs(['install', '--claude', '--claude-skill']).installTarget).toBeNull();
  });

  it('treats --codex-skill as a distinct target, so naming it with another target is ambiguous', () => {
    // The Codex Stop hook (--codex) and the Codex skills (--codex-skill) are two separate Codex
    // surfaces, like the Claude pair. Naming both, or either skill target with another, refuses.
    expect(parseCliArgs(['install', '--codex', '--codex-skill']).installTarget).toBeNull();
    expect(parseCliArgs(['install', '--claude-skill', '--codex-skill']).installTarget).toBeNull();
    expect(installRefusal(parseCliArgs(['install', '--codex', '--codex-skill']))?.exitCode).toBe(2);
    expect(installRefusal(parseCliArgs(['install', '--codex-skill', '--ci']))?.exitCode).toBe(2);
  });

  it('lists --codex-skill right after --codex among the target flags', () => {
    const flags: readonly string[] = INSTALL_TARGET_FLAGS;
    expect(flags.indexOf('--codex')).toBeGreaterThanOrEqual(0);
    expect(flags.indexOf('--codex-skill')).toBe(flags.indexOf('--codex') + 1);
  });

  it('leaves installTarget null when zero target flags are given', () => {
    expect(parseCliArgs(['install']).installTarget).toBeNull();
  });

  it('leaves installTarget null when more than one target flag is given', () => {
    expect(parseCliArgs(['install', '--overlay', '--claude']).installTarget).toBeNull();
    expect(parseCliArgs(['install', '--ci', '--branch-rule']).installTarget).toBeNull();
    // --docs-ci is a distinct target from --ci, so naming both is still ambiguous.
    expect(parseCliArgs(['install', '--ci', '--docs-ci']).installTarget).toBeNull();
  });

  it('does not treat --ci on a non-install command as an install target', () => {
    // --ci keeps its CI-mode meaning on check; it only names a target under install.
    const opts = parseCliArgs(['check', '--ci']);
    expect(opts.ci).toBe(true);
    expect(opts.installTarget).toBeNull();
  });

  it('parses --docs as an init flag, never as an install target', () => {
    // --docs selects the docs-manifest onboarding for init. It is not an install target,
    // so it must never resolve installTarget the way --docs-ci does.
    const initDocs = parseCliArgs(['init', '--docs']);
    expect(initDocs.command).toBe('init');
    expect(initDocs.docs).toBe(true);
    expect(initDocs.installTarget).toBeNull();
    // The two flags are distinct: --docs-ci must not set the init docs flag.
    expect(parseCliArgs(['install', '--docs-ci']).docs).toBe(false);
    // And --docs defaults off elsewhere.
    expect(parseCliArgs(['init']).docs).toBe(false);
  });
});

describe('parseCliArgs stop-hook host', () => {
  it('answers for Claude Code by default, and for Cursor or Codex with their flag', () => {
    expect(parseCliArgs(['stop-hook']).stopHookHost).toBe('claude');
    expect(parseCliArgs(['stop-hook', '--cursor']).stopHookHost).toBe('cursor');
    expect(parseCliArgs(['stop-hook', '--codex']).stopHookHost).toBe('codex');
  });

  it('chooses no host when both flags are given, so the command refuses', () => {
    expect(parseCliArgs(['stop-hook', '--cursor', '--codex']).stopHookHost).toBeNull();
  });

  it('never reads --codex on another command as a stop-hook host', () => {
    expect(parseCliArgs(['install', '--codex']).stopHookHost).toBe('claude');
    expect(parseCliArgs(['check', '--codex']).stopHookHost).toBe('claude');
  });
});

describe('installRefusal', () => {
  it('names every target flag when refusing zero or multiple targets', () => {
    const zero = installRefusal(parseCliArgs(['install']));
    expect(zero?.exitCode).toBe(2);
    for (const flag of INSTALL_TARGET_FLAGS) {
      expect(zero?.message).toContain(flag);
    }
    expect(installRefusal(parseCliArgs(['install', '--overlay', '--ci']))?.exitCode).toBe(2);
  });

  it('allows install with exactly one target', () => {
    expect(installRefusal(parseCliArgs(['install', '--overlay']))).toBeNull();
  });

  it('does not apply to non-install commands', () => {
    expect(installRefusal(parseCliArgs(['check']))).toBeNull();
    expect(installRefusal(parseCliArgs(['stop-hook']))).toBeNull();
  });
});

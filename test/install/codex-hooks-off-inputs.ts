/**
 * Lines of .codex/config.toml that turn Codex hooks off through a quoted key. The install tests and
 * the doctor tests both read them, so the two cannot drift apart.
 */

// TOML reads a quoted key as the same key, so each of these lines turns Codex hooks off. Each pair
// is the line as compact as TOML allows and the line with spaces around every part. The CRLF and
// trailing comment forms are built from them below.
const QUOTED_OFF_LINES: Array<[string, string, string]> = [
  ['[features]\n', '"codex_hooks"=false', '  "codex_hooks"   =   false  '],
  ['[features]\n', "'codex_hooks'=false", "  'codex_hooks'  =  false"],
  ['', 'features."hooks"=false', 'features . "hooks"  =  false'],
  ['', "features.'codex_hooks'=false", "  features . 'codex_hooks' = false  "],
  ['', '"features".hooks=false', '"features" . hooks = false'],
  ['', 'features={"hooks"=false}', 'features = {  "hooks"  =  false  }'],
  ['', "'features' = { 'codex_hooks' = false }", "  'features'={'codex_hooks'=false}"],
  ['', 'features = { model = "o3", "hooks" = false }', 'features = {model="o3","hooks"=false}'],
  ['[features]\n', '"hooks"=false', "  'hooks'   =  false"],
];

// Every form of each line: compact, spaced, with a trailing comment, and with CRLF line ends.
export function quotedOffInputs(): string[] {
  return QUOTED_OFF_LINES.flatMap(([before, compact, spaced]) => {
    const lf = [`${before}${compact}\n`, `${before}${spaced}\n`, `${before}${compact} # off for now\n`, `${before}${spaced}# off\n`];
    return [...lf, ...lf.map((text) => text.replace(/\n/g, '\r\n'))];
  });
}

// A double-quoted segment with a backslash may hold an escape that decodes to the key, so it counts.
// The backslash is built with String.fromCharCode so no escape in this file can drop it.
export const TOML_BACKSLASH = String.fromCharCode(92);

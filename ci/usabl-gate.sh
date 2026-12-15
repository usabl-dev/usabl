#!/bin/sh
# The usabl gate for a CI other than GitHub Actions.
#
# It runs the checks of the GitHub judge, the usabl-scan job, in one CI step and in the same order,
# and ends with one exit code:
#   0  pass: the accessibility verdict is verified, or no UI file changed, and no guarded file changed
#   1  block: a regression, the change adds accessibility barriers
#   2  block: accessibility passes, but a guarded file changed. A code owner must approve.
#   3  block: incomplete coverage or changed requirements that do not load at the head
#   4  could not run: nothing was judged
# Any exit other than 0 must fail the step. A wrong guess is never a pass: when the script cannot
# find or confirm an input, it exits 4. When accessibility fails and a guarded file changed too, it
# exits 1 or 3, never 2, so exit 2 always means accessibility passed.
#
# Inputs. Each is a plain environment variable or an argument, and an argument wins.
#   USABL_BASE           --base          The full commit id the trusted ref names: the tip of the
#                                        target branch, never the merge base. usabl reads its config
#                                        and policy at this commit, never the head.
#   USABL_HEAD           --head          The full commit id under test. The checkout must be at it.
#   USABL_TRUSTED_REF    --trusted-ref   The protected branch as the CI fetched it from the server,
#                                        as a full ref name such as refs/remotes/origin/main, or a
#                                        full commit id. The base must be the commit it names.
#   USABL_ENGINE         --engine        The absolute path of a usabl engine folder built from a
#                                        commit you pin, outside the checkout.
#   USABL_BUILD_ARCHIVE  --build         The absolute path of a tar archive of the head's build output.
#   USABL_OUT            --out           The absolute path of a new folder, outside the checkout, for
#                                        usabl-result.json and usabl-comment.md.
#   USABL_BUILD_SHA256   --build-sha256  Optional. The sha256 the build job gave for the archive.
#
# Run it with sh, never bash, by the path of this file, at the top of a fresh, full clone, at the
# head commit, with nothing changed. It first runs itself again under /usr/bin/env -i, so every
# program it runs gets only the inputs, PATH, HOME, TMPDIR, PLAYWRIGHT_BROWSERS_PATH, and the
# locale, and no setting such as LD_LIBRARY_PATH, NODE_OPTIONS, or a GIT_ variable that could make a
# program load code from the checkout. PATH entries, HOME, TMPDIR, and PLAYWRIGHT_BROWSERS_PATH must
# be absolute, not empty, and outside the checkout and the folder for the result, and each program
# it runs must really be outside both, also through links, so no program the change commits runs
# through PATH. Every tracked file on disk must hold the head commit's bytes. It prints no page
# text of its own: the report it prints is usabl's, scrubbed.
# See "Run the gate in another CI" in docs/guides/ci-gate.md.

# 0. Run again in a clean environment. This is the first command, so before it only the shell
# itself has read the environment, and this block runs only special builtins and the two programs
# at the fixed paths /usr/bin/env and /bin/sh. exec keeps the process id, so USABL_GATE_PID equal
# to $$ marks the clean run this block started. Read from standard input, or named without a
# folder, the script has no path to run again, so it stops.
case ${USABL_GATE_PID-} in
  "$$") ;;
  '')
    case $0 in
      */*)
        exec /usr/bin/env -i USABL_GATE_PID="$$" \
          ${USABL_BASE+"USABL_BASE=$USABL_BASE"} \
          ${USABL_HEAD+"USABL_HEAD=$USABL_HEAD"} \
          ${USABL_TRUSTED_REF+"USABL_TRUSTED_REF=$USABL_TRUSTED_REF"} \
          ${USABL_ENGINE+"USABL_ENGINE=$USABL_ENGINE"} \
          ${USABL_BUILD_ARCHIVE+"USABL_BUILD_ARCHIVE=$USABL_BUILD_ARCHIVE"} \
          ${USABL_OUT+"USABL_OUT=$USABL_OUT"} \
          ${USABL_BUILD_SHA256+"USABL_BUILD_SHA256=$USABL_BUILD_SHA256"} \
          ${PATH+"PATH=$PATH"} \
          ${HOME+"HOME=$HOME"} \
          ${TMPDIR+"TMPDIR=$TMPDIR"} \
          ${PLAYWRIGHT_BROWSERS_PATH+"PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH"} \
          ${LANG+"LANG=$LANG"} \
          ${LC_ALL+"LC_ALL=$LC_ALL"} \
          ${LC_COLLATE+"LC_COLLATE=$LC_COLLATE"} \
          ${LC_CTYPE+"LC_CTYPE=$LC_CTYPE"} \
          ${LC_MESSAGES+"LC_MESSAGES=$LC_MESSAGES"} \
          ${LC_MONETARY+"LC_MONETARY=$LC_MONETARY"} \
          ${LC_NUMERIC+"LC_NUMERIC=$LC_NUMERIC"} \
          ${LC_TIME+"LC_TIME=$LC_TIME"} \
          /bin/sh "$0" ${1+"$@"}
        exit 4
        ;;
    esac
    exec /usr/bin/env -i /bin/sh -c "printf 'usabl gate: could not run (exit 4). Nothing was judged, so this blocks.\n  - %s.\n' 'run it as sh followed by the path of this file, such as sh /path/to/ci/usabl-gate.sh. Read from standard input, or named without a folder, it has no path it can run again in a clean environment' >&2; exit 4"
    exit 4
    ;;
  *)
    exec /usr/bin/env -i /bin/sh -c "printf 'usabl gate: could not run (exit 4). Nothing was judged, so this blocks.\n  - %s.\n' 'USABL_GATE_PID is set. The script sets it only for the clean run it starts itself, so unset it' >&2; exit 4"
    exit 4
    ;;
esac

set -u

newline='
'
server_pid=

# Stop the build server, if it runs. This runs on every exit, so no server is left behind.
stop_server() {
  if [ -n "$server_pid" ]; then
    kill "$server_pid" 2>/dev/null || :
    wait "$server_pid" 2>/dev/null || :
    server_pid=
  fi
}
trap stop_server EXIT
trap 'exit 4' HUP INT TERM

# Exit 4 with the reason, and the lines in $2 when it is given. Nothing was judged, so the step must
# not pass.
could_not_run() {
  printf 'usabl gate: could not run (exit 4). Nothing was judged, so this blocks.\n  - %s.\n' "$1" >&2
  [ "$#" -lt 2 ] || printf '%s\n' "$2" >&2
  exit 4
}

# A full commit id: 40 or 64 lowercase hex characters. A shorter value can also be a branch name,
# which git would read as that branch. Step 2 checks the length against the repository's own hash.
is_commit_id() {
  case $1 in
    '' | *[!0123456789abcdef]*) return 1 ;;
  esac
  [ "${#1}" -eq 40 ] || [ "${#1}" -eq 64 ]
}

# Where the absolute path $1 is on disk, with every link followed, for a path that may not exist
# yet: the real path of the deepest part of it that exists, then the rest as written. It uses shell
# builtins only, so it runs before any program is trusted. It fails for a path through a link that
# leads nowhere, and for a .. part after a part that does not exist, because either could later
# lead anywhere.
place_of() {
  place_known=$1
  place_rest=
  until place_real=$(cd -P "$place_known" 2>/dev/null && pwd -P); do
    if [ -h "$place_known" ] || [ "$place_known" = / ]; then
      return 1
    fi
    place_rest=/${place_known##*/}$place_rest
    place_known=${place_known%/*}
    [ -n "$place_known" ] || place_known=/
  done
  case $place_rest/ in
    */../*) return 1 ;;
  esac
  place=${place_real%/}$place_rest
  printf '%s\n' "${place:-/}"
}

# True when the absolute path $1 is outside the checkout and outside the folder for the result.
outside() {
  outside_place=$(place_of "$1") || return 1
  case $outside_place/ in
    "$here"/* | "$out_place"/*) return 1 ;;
  esac
  return 0
}

# 1. Read and check every input before anything runs.
base=${USABL_BASE:-}
head=${USABL_HEAD:-}
trusted=${USABL_TRUSTED_REF:-}
engine=${USABL_ENGINE:-}
archive=${USABL_BUILD_ARCHIVE:-}
out=${USABL_OUT:-}
expected_digest=${USABL_BUILD_SHA256:-}

while [ "$#" -gt 0 ]; do
  case $1 in
    --base | --head | --trusted-ref | --engine | --build | --out | --build-sha256)
      if [ "$#" -lt 2 ]; then
        could_not_run "the argument $1 needs a value"
      fi
      case $1 in
        --base) base=$2 ;;
        --head) head=$2 ;;
        --trusted-ref) trusted=$2 ;;
        --engine) engine=$2 ;;
        --build) archive=$2 ;;
        --out) out=$2 ;;
        --build-sha256) expected_digest=$2 ;;
      esac
      shift 2
      ;;
    *)
      could_not_run "it does not know the argument $1. It takes --base, --head, --trusted-ref, --engine, --build, --out, and --build-sha256"
      ;;
  esac
done

[ -n "$base" ] || could_not_run "the base commit is not set: give USABL_BASE or --base"
[ -n "$head" ] || could_not_run "the head commit is not set: give USABL_HEAD or --head"
[ -n "$trusted" ] || could_not_run "the trusted ref is not set: give USABL_TRUSTED_REF or --trusted-ref"
[ -n "$engine" ] || could_not_run "the engine is not set: give USABL_ENGINE or --engine"
[ -n "$archive" ] || could_not_run "the build archive is not set: give USABL_BUILD_ARCHIVE or --build"
[ -n "$out" ] || could_not_run "the folder for the result is not set: give USABL_OUT or --out"

is_commit_id "$base" || could_not_run "the base commit must be a full commit id, 40 or 64 lowercase hex characters"
is_commit_id "$head" || could_not_run "the head commit must be a full commit id, 40 or 64 lowercase hex characters"

# The trusted ref is a full commit id, or a full ref name. git reads a short name such as
# origin/main as a tag or a local branch of that name first, and either could name another commit.
if ! is_commit_id "$trusted"; then
  case $trusted in
    refs/*) ;;
    *) could_not_run "the trusted ref must be a full ref name that starts with refs/, such as refs/remotes/origin/main, or a full commit id. git reads a short name as a tag or a local branch first" ;;
  esac
  case $trusted in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/-]* | *..* | */ | *//* | */.* | *.lock)
      could_not_run "the trusted ref must be a branch name of letters, digits, and . _ - / only"
      ;;
  esac
fi

# The folder for the result, without a slash at the end.
out=${out%"${out##*[!/]}"}

for path_input in "$engine" "$archive" "$out"; do
  case $path_input in
    /*) ;;
    *) could_not_run "the engine, the build archive, and the folder for the result must each be an absolute path" ;;
  esac
done

if [ -n "$expected_digest" ]; then
  case $expected_digest in
    *[!0123456789abcdef]*) could_not_run "USABL_BUILD_SHA256 must be 64 lowercase hex characters" ;;
  esac
  [ "${#expected_digest}" -eq 64 ] || could_not_run "USABL_BUILD_SHA256 must be 64 lowercase hex characters"
fi

# 2. Where it runs, PATH, the folder variables, the programs, and the checkout. Until PATH is
# checked, only shell builtins run: a program found through PATH in the checkout or in the folder
# for the result would be one the change chose, and git and usabl look programs up through the same
# PATH.
here=$(pwd -P) || could_not_run "it cannot read the folder it runs in"
[ -e "$here/.git" ] || could_not_run "run it at the top of the checkout. The folder it runs in, $here, holds no .git"
out_place=$(place_of "$out") ||
  could_not_run "it cannot tell where the folder for the result, $out, would be: a part of it is a link that leads nowhere, or a .. part follows a part that does not exist"
case $out_place/ in
  "$here"/*) could_not_run "the folder for the result is inside the checkout, where every file usabl writes would read as part of the change. Give a folder outside it, and copy the result in afterwards if your CI keeps files only from there" ;;
esac

path_rest=${PATH-}:
while [ -n "$path_rest" ]; do
  path_entry=${path_rest%%:*}
  path_rest=${path_rest#*:}
  case $path_entry in
    /*) ;;
    '') could_not_run "PATH has an empty entry, which stands for the folder a program runs in, such as the checkout. Remove it" ;;
    *) could_not_run "PATH has the relative entry $path_entry, which names a folder inside the checkout when a program runs there. Give only absolute entries" ;;
  esac
  outside "$path_entry" ||
    could_not_run "PATH has the entry $path_entry, which is inside the checkout or the folder for the result, or could lead there through a link that leads nowhere or a .. part, so a program found there could be one the change chose. Take it off PATH"
done

# HOME, TMPDIR, and PLAYWRIGHT_BROWSERS_PATH reach every program it runs, so each one that is set
# must be absolute and outside both folders too: git and Playwright read files from the home
# folder, Playwright runs the Chromium it finds in its browsers folder, and node and Chromium keep
# temporary files in TMPDIR. An empty value is no absolute path: node reads an empty HOME as a home
# folder of '', and Playwright then looks for Chromium in a .cache folder inside the checkout.
check_folder_variable() {
  case $2 in
    /*) ;;
    '') could_not_run "$1 is set but empty, so a program can read it as a relative path into the checkout: node reads an empty HOME as no home folder, and Playwright then looks for Chromium in the checkout. Give an absolute path outside the checkout and the folder for the result" ;;
    *) could_not_run "$1 is the relative path $2, which names a folder inside the checkout when a program runs there. Give an absolute path outside the checkout" ;;
  esac
  outside "$2" ||
    could_not_run "$1 is $2, which is inside the checkout or the folder for the result, or could lead there through a link that leads nowhere or a .. part, so a program could read a file the change chose from it. Give a folder outside both"
}
[ -n "${HOME+set}" ] || could_not_run "HOME must name an absolute folder outside the checkout"
check_folder_variable HOME "$HOME"
for locale in "${LANG-}" "${LC_ALL-}" "${LC_COLLATE-}" "${LC_CTYPE-}" "${LC_MESSAGES-}" "${LC_MONETARY-}" "${LC_NUMERIC-}" "${LC_TIME-}"; do
  case $locale in */*) could_not_run "a locale contains a slash. Use a locale name" ;; esac
done
[ -z "${TMPDIR+set}" ] || check_folder_variable TMPDIR "$TMPDIR"
[ -z "${PLAYWRIGHT_BROWSERS_PATH+set}" ] || check_folder_variable PLAYWRIGHT_BROWSERS_PATH "$PLAYWRIGHT_BROWSERS_PATH"

# The real path of the program file at the absolute path $1, with every link followed. Shell
# builtins cannot read a link, so a link is read with the readlink on PATH, and only when that
# readlink is no link itself and is outside both folders. It fails for a link that leads nowhere, a
# chain of more than 40 links, or a link it cannot read.
readlink_bin=
real_program() {
  program_at=$1
  program_links=0
  while [ -h "$program_at" ]; do
    program_links=$((program_links + 1))
    [ "$program_links" -le 40 ] || return 1
    if [ -z "$readlink_bin" ]; then
      readlink_found=$(command -v readlink) || return 1
      case $readlink_found in
        /*) ;;
        *) return 1 ;;
      esac
      if [ -h "$readlink_found" ] || ! [ -f "$readlink_found" ] || ! outside "$readlink_found"; then
        return 1
      fi
      readlink_bin=$readlink_found
    fi
    program_to=$("$readlink_bin" "$program_at" && printf x) || return 1
    program_to=${program_to%x}
    program_to=${program_to%"$newline"}
    case $program_to in
      '') return 1 ;;
      /*) program_at=$program_to ;;
      *) program_at=${program_at%/*}/$program_to ;;
    esac
  done
  [ -f "$program_at" ] || return 1
  place_of "$program_at"
}

# node is found once, and its real path is checked before it runs. It is asked for its own program
# from the root folder, so a version manager shim picks its version from no file in the checkout.
# The shim runs by the path PATH gave, because some shims read the name they were run by.
node_found=$(command -v node) || could_not_run "node must be on PATH"
case $node_found in
  /*) ;;
  *) could_not_run "node on PATH is not a program file" ;;
esac
node_real=$(real_program "$node_found") ||
  could_not_run "node on PATH, $node_found, is a link the script cannot follow. It leads nowhere or through more than 40 links, or readlink, which the script needs to read a link, is not on PATH, is a link itself, or is inside the checkout or the folder for the result"
outside "$node_real" ||
  could_not_run "node on PATH, $node_found, is the program $node_real, which is inside the checkout or the folder for the result"
node_bin=$(cd / && "$node_found" -p process.execPath) ||
  could_not_run "node on PATH, $node_found, did not say where its program is. A version manager shim needs a node version set for the root folder, where the script asks it"
case $node_bin in
  /*) ;;
  *) could_not_run "node on PATH did not say where its program is" ;;
esac
outside "$node_bin" || could_not_run "node runs the program $node_bin, which is inside the checkout or the folder for the result"

# Every other program is found once, and its real path, read by node, must be outside both folders.
# So a link from an outside folder into the checkout, such as one a setup step like npm link makes,
# is refused. It runs by the path PATH gave, which leads to that same file, so a program that reads
# the name it was run by, such as BusyBox, still works. A shell builtin of the name runs no file.
find_program() {
  found=$(command -v "$1") || could_not_run "$1 must be on PATH"
  case $found in
    /*) ;;
    *) return 0 ;;
  esac
  found_real=$(cd / && "$node_bin" -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]))' "$found") ||
    could_not_run "$1 on PATH, $found, is not a program file"
  outside "$found_real" ||
    could_not_run "$1 on PATH, $found, is the program $found_real, which is inside the checkout or the folder for the result"
}
find_program git
git_bin=$found
find_program mkdir
mkdir_bin=$found
find_program grep
grep_bin=$found
find_program cat
cat_bin=$found
find_program sleep
sleep_bin=$found

# Every git this script runs reads no settings from the home folder, where a job that shares the
# host could leave a filter program, starts no fsmonitor or hook program and no fetch, and reads
# each object as stored, so no replace ref in the clone makes it read one object as another.
checkout_crlf=
checkout_eol=
run_git() {
  [ -z "$checkout_crlf" ] || set -- -c "core.autocrlf=$checkout_crlf" "$@"
  [ -z "$checkout_eol" ] || set -- -c "core.eol=$checkout_eol" "$@"
  HOME=/dev/null XDG_CONFIG_HOME=/dev/null GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=none GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 \
    "$git_bin" -c core.fsmonitor= -c core.hooksPath=/dev/null -c hook.post-index-change.enabled=false \
      -c filter.lfs.process= -c filter.lfs.clean= -c filter.lfs.required=false "$@"
}

# The checkout: the top of a full clone, not shallow or sparse, at the head commit, with nothing
# changed and nothing ignored in it. usabl check reads guarded files from the checkout, so it must
# hold exactly the head commit's files. git status trusts what it recorded at checkout, so step 4
# also reads every file again.
top=$(run_git rev-parse --show-toplevel) ||
  could_not_run "git cannot read the checkout in $here. If git says its owner is not you, run the script as the user that owns the clone, or add the folder to safe.directory in git's system config: the script reads no git settings from the home folder"
[ "$top" = "$here" ] || could_not_run "run it at the top of the checkout, $top, not in $here"

format=$(run_git rev-parse --show-object-format 2>/dev/null) ||
  could_not_run "git could not say which hash this repository uses. usabl needs git 2.30 or later"
case $format in
  sha1) id_length=40 ;;
  sha256) id_length=64 ;;
  *) could_not_run "this repository uses the hash $format, which this script does not know" ;;
esac
# A value of the other length is no commit id in this repository, so git would read it as a name.
for id_input in "$base" "$head" "$trusted"; do
  if is_commit_id "$id_input" && [ "${#id_input}" -ne "$id_length" ]; then
    could_not_run "$id_input must be a full commit id of $id_length characters, the length of this repository's hash, $format. git reads a value of the other length as a tag or a branch name"
  fi
done

shallow=$(run_git rev-parse --is-shallow-repository 2>/dev/null) || could_not_run "git could not say whether this clone is shallow. usabl needs git 2.30 or later"
[ "$shallow" = false ] || could_not_run "this clone is shallow, so usabl cannot read the history it compares. Clone with full history, or run git fetch --unshallow first"

sparse=$(run_git config --type=bool --get core.sparseCheckout 2>/dev/null)
case $? in
  0) [ "$sparse" = false ] || could_not_run "this checkout is sparse, so files of the head commit may be missing from it, and usabl check reads guarded files from the checkout. Run it in a full checkout, or run git sparse-checkout disable first" ;;
  1) ;;
  *) could_not_run "git could not read core.sparseCheckout" ;;
esac
tracked=$(run_git ls-files -v) || could_not_run "git could not list the files in the checkout"
case $newline$tracked in
  *"$newline"[!H]*)
    could_not_run "a file in the checkout has a mark that keeps git from comparing it with the head commit, such as skip-worktree or assume-unchanged, so the file on disk may not be the head's. Run it in a fresh clone"
    ;;
esac

at=$(run_git rev-parse --verify --quiet --end-of-options 'HEAD^{commit}') || could_not_run "the checkout has no commit checked out"
[ "$at" = "$head" ] || could_not_run "the checkout is at $at, not at the head commit $head"

# Read only the two line-ending settings. No include or filter program runs here.
line_setting() {
  # Keep the final newline so an explicitly empty value differs from a missing key.
  if value=$("$git_bin" config --no-includes --get "$1" && printf '.'); then
    value=${value%"${newline}."}
    case "$1:$value" in
      core.autocrlf:true|core.autocrlf:false|core.autocrlf:input|core.eol:lf|core.eol:crlf|core.eol:native)
        printf '%s' "$value" ;;
      *) return 2 ;;
    esac
  else
    [ "$?" = 1 ]
  fi
}
checkout_crlf=$(line_setting core.autocrlf) || could_not_run "git could not read core.autocrlf"
checkout_eol=$(line_setting core.eol) || could_not_run "git could not read core.eol"

# Check the configuration of every populated submodule before Git compares working files.
# The index lists the submodule paths and their commits even when .gitmodules does not name them.
checkouts=$(
  cd / || exit 1
  HOME=/dev/null XDG_CONFIG_HOME=/dev/null GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=none GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 \
    "$node_bin" - "$git_bin" "$here" "$head" <<'NODE'
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const [, , git, root, head] = process.argv;
const pending = [[root, head]];
const checked = [];
const seen = new Set();
const gitlink = Buffer.from('160000 ');
const decoder = new TextDecoder('utf-8', { fatal: true });
function read(repo, args) {
  return spawnSync(git, ['-c', 'core.fsmonitor=', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: repo, maxBuffer: Infinity });
}
function shown(repo) {
  return JSON.stringify(path.relative(root, repo)).replace(/[^\x20-\x7e]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
function check(repo) {
  const where = repo === root ? 'the clone' : 'submodule ' + shown(repo);
  const top = read(repo, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || decoder.decode(top.stdout).replace(/\n$/, '') !== repo) {
    throw new Error('could not confirm the working directory of ' + where);
  }
  const config = read(repo, ['config', '--includes', '--show-scope', '--name-only', '-z', '--get-regexp', '^filter\\.']);
  if (config.status !== 0 && config.status !== 1) throw new Error('could not read filter settings for ' + where);
  const fields = config.stdout.toString('utf8').split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] === 'local' || fields[i] === 'worktree') {
      throw new Error(where + " defines a Git filter. Install custom filters in the administrator's system configuration");
    }
  }

  const index = read(repo, ['ls-files', '--stage', '-z']);
  if (index.status !== 0) throw new Error('could not list the index for ' + where);
  const data = index.stdout;
  for (let start = 0; start < data.length;) {
    const end = data.indexOf(0, start);
    if (end < 0) throw new Error('could not read the index for ' + where);
    const entry = data.subarray(start, end);
    start = end + 1;
    if (!entry.subarray(0, gitlink.length).equals(gitlink)) continue;
    const tab = entry.indexOf(9);
    if (tab < 0) throw new Error('could not read a submodule path in ' + where);
    const child = path.join(repo, decoder.decode(entry.subarray(tab + 1)));
    const stat = fs.lstatSync(child, { throwIfNoEntry: false });
    if (!stat) throw new Error('the submodule directory is missing: ' + shown(child));
    if (!stat.isDirectory() || fs.realpathSync(child) !== child) {
      throw new Error('the submodule path does not name its own directory: ' + shown(child));
    }
    if (fs.lstatSync(path.join(child, '.git'), { throwIfNoEntry: false })) {
      const record = /^160000 ([0-9a-f]+) 0$/.exec(entry.subarray(0, tab).toString('ascii'));
      if (!record) throw new Error('could not read the recorded submodule commit in ' + where);
      pending.push([child, record[1]]);
    } else if (fs.readdirSync(child).length) {
      throw new Error('a nonempty submodule directory has no Git checkout in ' + where);
    }
  }
}
try {
  while (pending.length) {
    const [repo, commit] = pending.pop();
    if (!seen.has(repo)) {
      seen.add(repo);
      check(repo);
      checked.push([repo, commit]);
    }
  }
  process.stdout.write(JSON.stringify(checked));
} catch (error) {
  console.error(error.code ? 'could not read a submodule directory' : error.message);
  process.exitCode = 1;
}
NODE
) || could_not_run "could not verify the checkout's Git configuration"

# Check the index and untracked files separately. A tracked file on disk may hold the
# content of a committed LFS pointer. Step 4 verifies it against the pointer.
run_git diff-index --cached --quiet --ignore-submodules=dirty "$head" -- || could_not_run "the checkout has staged changes"
changes=$(run_git ls-files --others --exclude-standard) || could_not_run "git could not list untracked files"
[ -z "$changes" ] || could_not_run "the checkout has changes git does not ignore: an untracked file"
ignored=$(run_git ls-files --others --ignored --exclude-standard) || could_not_run "git could not list ignored files"
[ -z "$ignored" ] || could_not_run "the checkout holds a file git ignores. Use a fresh clone and keep build output elsewhere"

# 3. The trusted ref names a commit, and the base is that commit. git reads a full ref name that
# does not exist as a tag of the same name, so a ref name must be a ref of exactly that name. usabl
# reads policy at the base. On GitHub the base is the target branch's tip, and the change's author
# cannot choose it. An older commit, such as the merge base, could miss a policy change made since.
if is_commit_id "$trusted"; then
  trusted_object=$trusted
else
  trusted_object=$(run_git show-ref --verify --hash "$trusted" 2>/dev/null) ||
    could_not_run "the trusted ref $trusted names no commit in this clone: there is no ref of that exact name. Fetch the protected branch from the server first"
fi
trusted_commit=$(run_git rev-parse --verify --quiet --end-of-options "$trusted_object^{commit}") ||
  could_not_run "the trusted ref $trusted names no commit in this clone. Fetch the protected branch from the server first"
run_git rev-parse --verify --quiet --end-of-options "$base^{commit}" > /dev/null ||
  could_not_run "the base commit $base is not in this clone. Fetch it first"
[ "$base" = "$trusted_commit" ] ||
  could_not_run "the base commit $base is not the commit the trusted ref $trusted names, $trusted_commit. usabl reads policy at the base, so give the trusted ref's commit as the base, never the merge base: an older commit could miss a policy change made since"
printf 'usabl gate: judging head %s against base %s, on the trusted ref %s\n' "$head" "$base" "$trusted"

# 4. The engine is outside the checkout, so nothing the change commits, such as a node_modules
# folder, is code the engine loads.
engine_real=$(cd -P "$engine" 2>/dev/null && pwd -P) || could_not_run "the engine folder $engine does not exist"
case $engine_real/ in
  "$here"/*) could_not_run "the engine is inside the checkout, so the change could choose the code that judges it. Build the engine in a folder outside the checkout" ;;
esac
cli=$engine_real/dist/cli.js
[ -f "$cli" ] || could_not_run "the engine folder $engine has no dist/cli.js. Build the engine with npm run build"

# The folder for the result is outside the checkout too, as step 2 checked. Every file written
# inside the checkout would read as part of the change.
[ -f "$archive" ] || could_not_run "the build archive $archive is not a file"
"$mkdir_bin" "$out" 2>/dev/null || could_not_run "could not make the folder for the result, $out. It must not exist yet, and the folder that holds it must"

# Compare every populated checkout with its recorded commit using a fresh index.
# A parent Git diff cannot verify a hydrated LFS file inside a submodule.
printf '%s\n' "$checkouts" > "$out/head-checkouts" || could_not_run "could not write the checkout list"
differs=$(cd "$out" && "$node_bin" - "$here" "$git_bin" <<'NODE'
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");
const path = require("node:path");
const [, , root, git] = process.argv;
const index = path.resolve("head.index");
const environment = { ...process.env, HOME: "/dev/null", XDG_CONFIG_HOME: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" };
const settings = ["-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "hook.post-index-change.enabled=false",
  "-c", "filter.lfs.process=", "-c", "filter.lfs.clean=", "-c", "filter.lfs.required=false"];
const decoder = new TextDecoder("utf-8", { fatal: true });
let mismatchCount = 0;
function noteMismatch(name, reason = "") {
  mismatchCount++;
  if (mismatchCount <= 10) {
    const text = JSON.stringify(name) + reason;
    console.log("      " + text.replace(/[^\x20-\x7e]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
  }
}
function readGit(repo, ...args) {
  return execFileSync(git, [...settings, ...args], { cwd: repo, env: environment, encoding: "utf8", maxBuffer: Infinity });
}
function checkoutSettings(repo) {
  const args = [];
  for (const [key, allowed] of [["core.autocrlf", ["true", "false", "input"]], ["core.eol", ["lf", "crlf", "native"]]]) {
    // Read only these data values from the complete config. Every compare below excludes home filters.
    const value = spawnSync(git, ["config", "--no-includes", "--get", key], { cwd: repo, encoding: "utf8" });
    if (value.status === 1) continue;
    const text = value.stdout.replace(/\n$/, "");
    if (value.status !== 0 || !allowed.includes(text)) throw new Error("could not read " + key);
    args.push("-c", key + "=" + text);
  }
  return args;
}
async function matchesPointer(repo, oid, name) {
  const blobSize = Number(readGit(repo, "cat-file", "-s", oid));
  if (blobSize >= 1024) return false;
  const pointer = readGit(repo, "cat-file", "blob", oid);
  if (pointer.startsWith("version https://git-lfs.github.com/spec/v1\n") && /^ext-/m.test(pointer)) return "unsupported LFS extension";
  const match = /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (0|[1-9][0-9]*)\n?$/.exec(pointer);
  if (!match || match[0] !== pointer) return false;
  const file = path.join(repo, name);
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile() || st.size !== BigInt(match[2])) return false;
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })) hash.update(chunk);
  return hash.digest("hex") === match[1];
}
async function verify(repo, commit) {
  const prefix = path.relative(root, repo);
  if (prefix) {
    const current = readGit(repo, "rev-parse", "--verify", "HEAD^{commit}").trimEnd();
    const staged = readGit(repo, "diff-index", "--cached", "--name-only", "-z", "--ignore-submodules=dirty", commit, "--");
    const untracked = readGit(repo, "ls-files", "--others", "-z");
    if (current !== commit || staged || untracked) {
      noteMismatch(prefix, " (submodule commit, index or untracked files differ)");
      return;
    }
  }
  const options = [...settings, ...checkoutSettings(repo), "-c", "core.sparseCheckout=false"];
  const compare = (...args) => execFileSync(git, [...options, ...args],
    { cwd: repo, env: { ...environment, GIT_INDEX_FILE: index }, maxBuffer: Infinity });
  try {
    compare("read-tree", commit);
    compare("update-index", "-q", "--refresh");
    const raw = compare("diff-files", "--raw", "--no-abbrev", "-z", "--ignore-submodules=all");
    const fields = decoder.decode(raw).split("\0");
    if (fields.pop() !== "" || fields.length % 2) throw new Error("invalid git output");
    for (let i = 0; i < fields.length; i += 2) {
      const header = /^:(\d{6}) (\d{6}) ([0-9a-f]+) [0-9a-f]+ [A-Z]$/.exec(fields[i]);
      if (!header) throw new Error("invalid git entry");
      const [, before, after, oid] = header;
      const name = fields[i + 1];
      let reason = "";
      if (before === after && (before === "100644" || before === "100755")) {
        const match = await matchesPointer(repo, oid, name);
        if (match === true) continue;
        if (typeof match === "string") {
          reason = " (" + match + ")";
        } else {
          const filter = readGit(repo, "check-attr", "--cached", "-z", "filter", "--", name).split("\0")[2];
          if (filter && !["unset", "unspecified", "lfs"].includes(filter)) {
            reason = " (filter " + JSON.stringify(filter) + " must be installed in the system configuration)";
          }
        }
      }
      noteMismatch(path.join(prefix, name), reason);
    }
  } finally {
    fs.rmSync(index, { force: true });
  }
}
async function main() {
  const checkouts = JSON.parse(fs.readFileSync("head-checkouts", "utf8"));
  fs.unlinkSync("head-checkouts");
  for (const [repo, commit] of checkouts) await verify(repo, commit);
  if (mismatchCount > 10) console.log("      and " + (mismatchCount - 10) + " more");
}
main().catch(() => { process.exitCode = 1; });
NODE
) || could_not_run "could not verify the tracked files against their recorded commits"
[ -z "$differs" ] ||
  could_not_run "a file in the checkout is not the head commit's file, though git status can read clean. Check its content, mode, LFS pointer size and SHA-256, or the administrator's filter settings" "$differs"

# 5. The build archive matches the digest the build job gave, when it gave one. The digest of the
# archive this script reads is what the Result records, so the verdict names the bytes it judged.
digest=$(cd "$out" && "$node_bin" -e '
const hash = require("node:crypto").createHash("sha256");
require("node:fs").createReadStream(process.argv[1])
  .on("error", () => process.exit(1))
  .on("data", (chunk) => hash.update(chunk))
  .on("end", () => process.stdout.write(hash.digest("hex")));
' "$archive") || could_not_run "could not read the build archive $archive"
if [ -n "$expected_digest" ] && [ "$digest" != "$expected_digest" ]; then
  could_not_run "the build archive does not match USABL_BUILD_SHA256, the digest the build job gave, so it may not be the build that job made"
fi
USABL_BUILD_DIGEST=$digest
export USABL_BUILD_DIGEST

# 6. Unpack the build: regular files and folders only, no absolute path, no .. part, into a new
# folder, within usabl's size bounds.
(cd "$out" && "$node_bin" "$cli" extract-build --archive "$archive" --into "$out/build") ||
  could_not_run "usabl extract-build refused the build archive. Its reason is above"

# 7. Serve the build on the origin of appBaseUrl in usabl.config.json at the base commit. The
# server binds only a loopback host with an explicit port, so the change cannot move the judge to
# a server of its own.
"$node_bin" "$cli" serve-build --dir "$out/build" --trusted-ref "$base" > "$out/serve.log" 2>&1 &
server_pid=$!
tries=0
until "$grep_bin" -q 'usabl: serving' "$out/serve.log" 2>/dev/null; do
  if ! kill -0 "$server_pid" 2>/dev/null || [ "$tries" -ge 60 ]; then
    "$cat_bin" "$out/serve.log" >&2
    could_not_run "the build server did not start. Its log is above"
  fi
  tries=$((tries + 1))
  "$sleep_bin" 1
done

# 8. The judge. The trusted ref is the base commit, so the change cannot rewrite the policy it is
# judged by. The browser reaches only the trusted origins, with Chromium's sandbox on.
code=0
"$node_bin" "$cli" check --ci --trusted-ref "$base" --isolated-browser --json > "$out/usabl-result.json" || code=$?

# 9. Stop the build server.
stop_server

# 10. Check the Result before anything reads it: the schema, an exit code that matches the process,
# the isolated browser, the build digest, and the list of guarded paths. Node builtins only, run
# outside the checkout. The answer is hold or clear, and with hold, the paths usabl named.
answer=$(cd "$out" && USABL_EXIT=$code USABL_RESULT="$out/usabl-result.json" "$node_bin" <<'NODE'
const fs = require('node:fs');
const refuse = (why) => {
  process.stderr.write('usabl gate: the Result is not valid: ' + why + '\n');
  process.exit(1);
};
let result;
try {
  result = JSON.parse(fs.readFileSync(process.env.USABL_RESULT, 'utf8'));
} catch {
  refuse('it is missing or is not JSON');
}
if (result === null || typeof result !== 'object') refuse('it is not a JSON object');
const capturedExit = Number(process.env.USABL_EXIT);
if (result.schemaVersion !== 'usabl.result.v1') refuse('it has an unsupported schema');
if (!Number.isInteger(result.exitCode)) refuse('it has no integer exit code');
if (!Number.isInteger(capturedExit) || result.exitCode !== capturedExit) refuse('its exit code does not match the exit code of usabl check');
if (result.accessibilityExitCode === 2) refuse('its accessibilityExitCode is 2, which usabl never writes');
const judge = result.judge;
if (judge === null || typeof judge !== 'object' || judge.isolatedBrowser !== true) refuse('the Result does not record the isolated browser');
if (judge.buildDigest !== process.env.USABL_BUILD_DIGEST) refuse('the Result does not record the digest of the build this script read');
const guarded = result.dirtyGuardedPaths;
if (!Array.isArray(guarded) || !guarded.every((path) => typeof path === 'string')) refuse('it has no list of guarded paths');
if (result.verdict !== 'approval_required') {
  process.stdout.write('clear');
  process.exit(0);
}
// Each path as a JSON string of printable ASCII, so a name with a control or bidirectional
// character prints as an escape, never as itself.
const shown = (path) => '      ' + JSON.stringify(path).replace(/[^\x20-\x7e]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const lines = guarded.slice(0, 50).map(shown);
if (guarded.length > 50) lines.push('      and ' + (guarded.length - 50) + ' more, in dirtyGuardedPaths in usabl-result.json');
if (guarded.length === 0) lines.push('      none named; the usabl report says why');
process.stdout.write(['hold', ...lines].join('\n'));
NODE
) || could_not_run "the judge produced no valid Result, so there is no usabl report. The reason is above"
policy=${answer%%"$newline"*}
guarded_lines=${answer#"$policy"}
guarded_lines=${guarded_lines#"$newline"}
case $policy in
  hold | clear) ;;
  *) could_not_run "the check of the Result gave no policy answer, so the script cannot tell whether a guarded file changed" ;;
esac

enforce_exit=0
(cd "$out" && "$node_bin" "$cli" enforce accessibility < "$out/usabl-result.json") || enforce_exit=$?

# 11. The report a pull request comment would carry, with the noise budget from the config at the
# base commit. A base with no config gets the default budget. Page text in it is scrubbed.
run_git cat-file blob "$base:usabl.config.json" > "$out/base-usabl.config.json" 2>/dev/null || :
(cd "$out" && "$node_bin" "$cli" comment --config "$out/base-usabl.config.json" < "$out/usabl-result.json" > "$out/usabl-comment.md") || :
report=no
if [ -s "$out/usabl-comment.md" ] && "$grep_bin" -q -F '<!-- usabl-report -->' "$out/usabl-comment.md"; then
  report=yes
  printf 'usabl report, also in %s:\n\n' "$out/usabl-comment.md"
  "$cat_bin" "$out/usabl-comment.md"
  printf '\n'
fi

# 12. Decide. Accessibility first, then the report, then policy, so exit 2 always means
# accessibility passed. With a guarded change, it names the paths usabl decided from, so a team can
# check each one against its code owner rules.
guarded_also() {
  if [ "$policy" = hold ]; then
    printf '  - a guarded file changed too, or the requirements could not be loaded, so a code owner must also approve this change. usabl names these paths:\n%s\n' "$guarded_lines"
  fi
}
case $enforce_exit in
  0)
    [ "$report" = yes ] || could_not_run "the usabl report did not render. Its reason is above"
    # Check commits independently of the scan and retain the byte check on the checkout.
    # The trusted engine reads requirements as data. It never applies the head's policy.
    refs_exit=0
    refs_answer=$("$node_bin" "$cli" enforce policy-refs --trusted-ref "$base" < "$out/usabl-result.json") || refs_exit=$?
    case "$refs_exit:$refs_answer" in
      0:clear) ;;
      2:hold)
        [ "$policy" = hold ] || could_not_run "the policy check named a change the scan did not report"
        ;;
      3:broken)
        printf 'usabl gate: block (exit 3). Fix the changed requirements. Approval cannot clear this failure.\n'
        exit 3
        ;;
      *) could_not_run "the policy check could not compare this head with the trusted base" ;;
    esac
    if [ "$refs_exit" = 2 ]; then
      printf 'usabl gate: block (exit 2). Accessibility passes, but a code owner must approve this change.\n'
      printf '  - usabl names these paths:\n%s\n' "$guarded_lines"
      printf '  - this script cannot see approvals. Let exit 2 through only as "When you may let exit 2 through" in docs/guides/ci-gate.md says, and only when a code owner rule covers each path above\n'
      exit 2
    fi
    printf 'usabl gate: pass. Accessibility and policy both pass for this head.\n'
    exit 0
    ;;
  1)
    printf 'usabl gate: block (exit 1). The accessibility verdict is fail.\n'
    printf '  - this change adds accessibility barriers; the usabl report lists them\n'
    guarded_also
    exit 1
    ;;
  3)
    printf 'usabl gate: block (exit 3). The accessibility verdict is fail.\n'
    printf '  - usabl could not check or decide all of this change; the usabl report says what is left\n'
    guarded_also
    exit 3
    ;;
  *)
    could_not_run "the usabl run reached no accessibility verdict; the usabl report says why"
    ;;
esac

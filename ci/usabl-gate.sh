#!/bin/sh
# The usabl gate for a CI other than GitHub Actions.
#
# It runs the checks of the GitHub judge, the usabl-scan job, in one CI step and in the same order,
# and ends with one exit code:
#   0  pass: the accessibility verdict is verified, or no UI file changed, and no guarded file changed
#   1  block: a regression, the change adds accessibility barriers
#   2  block: accessibility passes, but a guarded file changed or the requirements could not be
#      loaded, so a code owner must approve. This script cannot see that approval.
#   3  block: not covered, usabl could not check or decide all of this change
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
# Run it with sh at the top of a fresh, full clone, at the head commit, with nothing changed. Every
# PATH entry must be absolute and outside the checkout and the folder for the result, and node and
# git are each run by their full path, so it runs no program the change chose. It prints no page
# text of its own: the report it prints is usabl's, scrubbed.
# See "Run the gate in another CI" in docs/guides/ci-gate.md.

# A shell such as bash takes functions from the environment, and one named like a command runs in
# its place. None of these is a function here.
unset -f '[' cat cd command git grep kill mkdir node printf pwd sleep test wait 2>/dev/null || :

set -u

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

# Exit 4 with the reason. Nothing was judged, so the step must not pass.
could_not_run() {
  printf 'usabl gate: could not run (exit 4). Nothing was judged, so this blocks.\n  - %s.\n' "$1" >&2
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

# 2. Where it runs, PATH, node and git, and the checkout. Until PATH is checked, only shell builtins
# run: a program found through PATH in the checkout or in the folder for the result would be one
# the change chose, and git and usabl look programs up through the same PATH.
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

# node and git are each found once, by their real paths, and run by that path from then on. node is
# asked for its own path from the root folder, so a version manager shim picks its version from no
# file in the checkout.
command -v node > /dev/null 2>&1 || could_not_run "node must be on PATH"
node_bin=$(cd / && node -p process.execPath) || could_not_run "node on PATH did not say where its program is"
case $node_bin in
  /*/*) node_folder=${node_bin%/*} ;;
  /*) node_folder=/ ;;
  *) could_not_run "node on PATH did not say where its program is" ;;
esac
outside "$node_folder" || could_not_run "node runs the program $node_bin, which is inside the checkout or the folder for the result"
git_found=$(command -v git) || could_not_run "git must be on PATH"
git_bin=$(cd / && "$node_bin" -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]))' "$git_found") ||
  could_not_run "git on PATH, $git_found, is not a program file"
case $git_bin in
  /*/*) git_folder=${git_bin%/*} ;;
  /*) git_folder=/ ;;
  *) could_not_run "git on PATH, $git_found, is not a program file" ;;
esac
outside "$git_folder" || could_not_run "git on PATH is the program $git_bin, which is inside the checkout or the folder for the result"

# Every git this script runs reads no settings from the home folder, where a job that shares the
# host could leave a filter program, and starts no fsmonitor or hook program and no fetch.
run_git() {
  HOME=/dev/null XDG_CONFIG_HOME=/dev/null GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=none GIT_NO_LAZY_FETCH=1 \
    "$git_bin" -c core.fsmonitor= -c core.hooksPath=/dev/null "$@"
}

# The checkout: the top of a full clone, not shallow or sparse, at the head commit, with nothing
# changed and nothing ignored in it. usabl check reads guarded files from the checkout, so it must
# hold exactly the head commit's files.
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
newline='
'
case $newline$tracked in
  *"$newline"[!H]*)
    could_not_run "a file in the checkout has a mark that keeps git from comparing it with the head commit, such as skip-worktree or assume-unchanged, so the file on disk may not be the head's. Run it in a fresh clone"
    ;;
esac

at=$(run_git rev-parse --verify --quiet --end-of-options 'HEAD^{commit}') || could_not_run "the checkout has no commit checked out"
[ "$at" = "$head" ] || could_not_run "the checkout is at $at, not at the head commit $head"

changes=$(run_git status --porcelain --untracked-files=all 2>/dev/null) ||
  could_not_run "git could not list the changes in the checkout"
[ -z "$changes" ] ||
  could_not_run "the checkout has changes git does not ignore: an edited, staged, or untracked file. The judge reads the head commit as it is, so run it in a fresh clone and build the app elsewhere"
ignored=$(run_git status --porcelain --untracked-files=all --ignored 2>/dev/null) ||
  could_not_run "git could not list the files git ignores in the checkout"
[ -z "$ignored" ] ||
  could_not_run "the checkout holds a file git ignores, such as a cache or a file left by another job. The judge reads the checkout as the head commit, so run it in a fresh clone, and keep caches and archives outside the checkout"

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
mkdir "$out" 2>/dev/null || could_not_run "could not make the folder for the result, $out. It must not exist yet, and the folder that holds it must"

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
until grep -q 'usabl: serving' "$out/serve.log" 2>/dev/null; do
  if ! kill -0 "$server_pid" 2>/dev/null || [ "$tries" -ge 60 ]; then
    cat "$out/serve.log" >&2
    could_not_run "the build server did not start. Its log is above"
  fi
  tries=$((tries + 1))
  sleep 1
done

# 8. The judge. The trusted ref is the base commit, so the change cannot rewrite the policy it is
# judged by. The browser reaches only the trusted origins, with Chromium's sandbox on.
code=0
"$node_bin" "$cli" check --ci --trusted-ref "$base" --isolated-browser --json > "$out/usabl-result.json" || code=$?

# 9. Stop the build server.
stop_server

# 10. Check the Result before anything reads it: the schema, an exit code that matches the process,
# the isolated browser, and the build digest. Node builtins only, run outside the checkout.
policy=$(cd "$out" && USABL_EXIT=$code USABL_RESULT="$out/usabl-result.json" "$node_bin" <<'NODE'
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
process.stdout.write(result.verdict === 'approval_required' ? 'hold' : 'clear');
NODE
) || could_not_run "the judge produced no valid Result, so there is no usabl report. The reason is above"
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
if [ -s "$out/usabl-comment.md" ] && grep -q -F '<!-- usabl-report -->' "$out/usabl-comment.md"; then
  report=yes
  printf 'usabl report, also in %s:\n\n' "$out/usabl-comment.md"
  cat "$out/usabl-comment.md"
  printf '\n'
fi

# 12. Decide. Accessibility first, then the report, then policy, so exit 2 always means
# accessibility passed.
guarded_also() {
  if [ "$policy" = hold ]; then
    printf '  - a guarded file changed too, or the requirements could not be loaded, so a code owner must also approve this change\n'
  fi
}
case $enforce_exit in
  0)
    [ "$report" = yes ] || could_not_run "the usabl report did not render. Its reason is above"
    if [ "$policy" = hold ]; then
      printf 'usabl gate: block (exit 2). Accessibility passes, but a code owner must approve this change.\n'
      printf '  - a guarded file changed, or the requirements could not be loaded; the usabl report says which\n'
      printf '  - this script cannot see approvals. Let exit 2 through only as "When you may let exit 2 through" in docs/guides/ci-gate.md says\n'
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

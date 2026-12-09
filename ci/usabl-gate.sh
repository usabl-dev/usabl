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
#   USABL_BASE           --base          The full commit id the change is compared against. usabl
#                                        reads its config and policy at this commit, never the head.
#   USABL_HEAD           --head          The full commit id under test. The checkout must be at it.
#   USABL_TRUSTED_REF    --trusted-ref   The protected branch as the CI fetched it from the server,
#                                        as a full ref name such as refs/remotes/origin/main, or a
#                                        full commit id. The base must be on it.
#   USABL_ENGINE         --engine        The absolute path of a usabl engine folder built from a
#                                        commit you pin, outside the checkout.
#   USABL_BUILD_ARCHIVE  --build         The absolute path of a tar archive of the head's build output.
#   USABL_OUT            --out           The absolute path of a new folder, outside the checkout, for
#                                        usabl-result.json and usabl-comment.md.
#   USABL_BUILD_SHA256   --build-sha256  Optional. The sha256 the build job gave for the archive.
#
# Run it at the top of a full clone, at the head commit, with nothing changed. It runs no code from
# the checkout. It prints no page text of its own: the report it prints is usabl's, scrubbed.
# See "Run the gate in another CI" in docs/guides/ci-gate.md.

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

# A full commit id: exactly 40 or 64 lowercase hex characters. A shorter value can also be a branch
# name, which git would read as that branch.
is_commit_id() {
  case $1 in
    '' | *[!0123456789abcdef]*) return 1 ;;
  esac
  [ "${#1}" -eq 40 ] || [ "${#1}" -eq 64 ]
}

# True when the program $1 that PATH finds is in a folder outside $2. A program found in a folder
# inside the checkout would be code the change chose.
found_outside() {
  found=$(command -v "$1" 2>/dev/null) || return 1
  case $found in
    /*) ;;
    *) return 1 ;;
  esac
  found_dir=$(cd "$(dirname "$found")" 2>/dev/null && pwd -P) || return 1
  case $found_dir/ in
    "$2"/*) return 1 ;;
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

# 2. The checkout: the top of a full clone, at the head commit, with nothing changed, and git and
# node from outside it.
here=$(pwd -P) || could_not_run "it cannot read the folder it runs in"
found_outside git "$here" || could_not_run "git must be on PATH, in a folder outside the checkout"
found_outside node "$here" || could_not_run "node must be on PATH, in a folder outside the checkout"

top=$(git rev-parse --show-toplevel 2>/dev/null) || could_not_run "the folder it runs in, $here, is not in a git checkout"
[ "$top" = "$here" ] || could_not_run "run it at the top of the checkout, $top, not in $here"

shallow=$(git rev-parse --is-shallow-repository 2>/dev/null) || could_not_run "git could not say whether this clone is shallow. usabl needs git 2.30 or later"
[ "$shallow" = false ] || could_not_run "this clone is shallow, so usabl cannot read the history it compares. Clone with full history, or run git fetch --unshallow first"

at=$(git rev-parse --verify --quiet --end-of-options 'HEAD^{commit}') || could_not_run "the checkout has no commit checked out"
[ "$at" = "$head" ] || could_not_run "the checkout is at $at, not at the head commit $head"

changes=$(git -c core.fsmonitor=false status --porcelain --untracked-files=all 2>/dev/null) ||
  could_not_run "git could not list the changes in the checkout"
[ -z "$changes" ] ||
  could_not_run "the checkout has changes git does not ignore: an edited, staged, or untracked file. The judge reads the head commit as it is, so run it in a fresh clone and build the app elsewhere"

# 3. The trusted ref names a commit, the base commit is in the clone, and the base is that commit
# or a commit before it on that branch. usabl reads policy at the base, so a base the trusted
# branch never held could carry policy no one approved.
trusted_commit=$(git rev-parse --verify --quiet --end-of-options "$trusted^{commit}") ||
  could_not_run "the trusted ref $trusted names no commit in this clone. Fetch the protected branch from the server first"
git rev-parse --verify --quiet --end-of-options "$base^{commit}" > /dev/null ||
  could_not_run "the base commit $base is not in this clone. Fetch it first"
git merge-base --is-ancestor "$base" "$trusted_commit" 2>/dev/null ||
  could_not_run "the base commit $base is not on the trusted ref $trusted: it is neither the commit the trusted ref names nor a commit before it, so the policy at it is not trusted"
printf 'usabl gate: judging head %s against base %s, on the trusted ref %s\n' "$head" "$base" "$trusted"

# 4. The engine is outside the checkout, so nothing the change commits, such as a node_modules
# folder, is code the engine loads.
engine_real=$(cd "$engine" 2>/dev/null && pwd -P) || could_not_run "the engine folder $engine does not exist"
case $engine_real/ in
  "$here"/*) could_not_run "the engine is inside the checkout, so the change could choose the code that judges it. Build the engine in a folder outside the checkout" ;;
esac
cli=$engine_real/dist/cli.js
[ -f "$cli" ] || could_not_run "the engine folder $engine has no dist/cli.js. Build the engine with npm run build"

# The folder for the result is outside the checkout too. Every file written inside it would read
# as part of the change.
out_parent=$(cd "$(dirname "$out")" 2>/dev/null && pwd -P) || could_not_run "the folder that would hold $out does not exist"
case $out_parent/ in
  "$here"/*) could_not_run "the folder for the result is inside the checkout, where every file usabl writes would read as part of the change. Give a folder outside it, and copy the result in afterwards if your CI keeps files only from there" ;;
esac
[ -f "$archive" ] || could_not_run "the build archive $archive is not a file"
mkdir "$out" 2>/dev/null || could_not_run "could not make the folder for the result, $out. It must not exist yet, and the folder that holds it must"

# 5. The build archive matches the digest the build job gave, when it gave one. The digest of the
# archive this script reads is what the Result records, so the verdict names the bytes it judged.
digest=$(cd "$out" && node -e '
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
(cd "$out" && node "$cli" extract-build --archive "$archive" --into "$out/build") ||
  could_not_run "usabl extract-build refused the build archive. Its reason is above"

# 7. Serve the build on the origin of appBaseUrl in usabl.config.json at the base commit. The
# server binds only a loopback host with an explicit port, so the change cannot move the judge to
# a server of its own.
node "$cli" serve-build --dir "$out/build" --trusted-ref "$base" > "$out/serve.log" 2>&1 &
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
node "$cli" check --ci --trusted-ref "$base" --isolated-browser --json > "$out/usabl-result.json" || code=$?

# 9. Stop the build server.
stop_server

# 10. Check the Result before anything reads it: the schema, an exit code that matches the process,
# the isolated browser, and the build digest. Node builtins only, run outside the checkout.
policy=$(cd "$out" && USABL_EXIT=$code USABL_RESULT="$out/usabl-result.json" node <<'NODE'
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

enforce_exit=0
(cd "$out" && node "$cli" enforce accessibility < "$out/usabl-result.json") || enforce_exit=$?

# 11. The report a pull request comment would carry, with the noise budget from the config at the
# base commit. A base with no config gets the default budget. Page text in it is scrubbed.
git cat-file blob "$base:usabl.config.json" > "$out/base-usabl.config.json" 2>/dev/null || :
(cd "$out" && node "$cli" comment --config "$out/base-usabl.config.json" < "$out/usabl-result.json" > "$out/usabl-comment.md") || :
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
      printf '  - this script cannot see approvals. Let exit 2 through only where your forge requires a code owner to approve this change\n'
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

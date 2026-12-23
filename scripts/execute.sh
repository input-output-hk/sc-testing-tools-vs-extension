#!/usr/bin/env bash
# Resolve and execute in the same Nix environment, including Docker's system.
set -euo pipefail
transport=$1
action=$2
shift 2
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
source "$dir/parse-args.sh"
parse_script_args "$action" "$@"

if [[ $transport == docker ]]; then
  exec docker run --rm -i \
    -v pbt-extension-nix-store:/nix \
    -v "$PROJECT_PATH:/project" -w /project \
    -v "$dir:/pbt:ro" \
    nixos/nix sh -lc '
      git config --system --add safe.directory /project
      exec bash /pbt/execute.sh nix "$@" --project-path /project
    ' pbt "$action" "$@"
fi

cd -- "$PROJECT_PATH"
flags=(--accept-flake-config --extra-experimental-features 'nix-command flakes' --no-write-lock-file)
if [[ $action == resolve ]]; then
  export PBT_TARGETS
  exec nix eval "${flags[@]}" --impure --json --file "$dir/resolve.nix"
fi

target="$PACKAGE_NAME:test:$TEST_SUITE_NAME"
if [[ $REPORTER == tasty ]]; then
  if [[ $action == list ]]; then
    args=(--list-tests)
  else
    args=(--color=never --ansi-tricks=false --hide-progress --min-duration-to-report=0)
    if [[ -n $PATTERN ]]; then args+=("--pattern=$PATTERN"); fi
  fi
elif [[ $action == list ]]; then
  args=(--list-tests-json)
else
  args=(--streaming-json)
  if [[ -n $TEST_IDS ]]; then args+=(--test-id "$TEST_IDS"); fi
fi

if [[ $RUNNER == run ]]; then
  if [[ -n $ROUNDS ]]; then
    export TASTY_QUICKCHECK_TESTS="$ROUNDS"
  else
    unset TASTY_QUICKCHECK_TESTS
  fi
  exec nix run "${flags[@]}" ".#$target" -- "${args[@]}"
fi

# Cabal's default detail level may swallow stdout. Forward each option verbatim.
cabal_args=(test -v0 "$target" --test-show-details=direct)
if [[ -n $PROJECT_FILE ]]; then cabal_args+=("--project-file=$PROJECT_FILE"); fi
if [[ $REPORTER == tasty ]]; then cabal_args+=("--test-wrapper=$dir/tasty-wrapper.sh"); fi
for arg in "${args[@]}"; do cabal_args+=("--test-option=$arg"); done

# A shell hook may print a greeting or change directory. Reserve fd 3 for
# test output and restore the requested working directory and rounds afterwards.
# shellcheck disable=SC2016  # Bash in the development shell expands its own arguments.
exec nix develop "${flags[@]}" . -c bash -ec '
  cd -- "$1"
  if [[ -n $2 ]]; then export TASTY_QUICKCHECK_TESTS="$2"; else unset TASTY_QUICKCHECK_TESTS; fi
  reporter=$3
  shift 3
  if [[ $reporter == tasty ]]; then exec cabal "$@"; fi
  exec cabal "$@" >&3 3>&-
' pbt "$PWD/$PACKAGE_DIR" "$ROUNDS" "$REPORTER" "${cabal_args[@]}" 3>&1 1>&2

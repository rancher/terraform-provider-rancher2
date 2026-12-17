#!/usr/bin/env bash
# Wrapper script to exercise models in the correct environment

set -euo pipefail

show_help() {
  cat <<EOF
Usage: exercise-cron.sh [options]

Wrapper script to exercise models in the correct environment for headless cron execution.

Options:
  -h, --help    Show this help message and exit
EOF
}

# parse_args handles the command-line argument contract.
# Note: This is intentionally simplified to support a single-parameter contract
# (specifically checking for -h/--help) and does not support multi-argument shifting.
parse_args() {
  case "${1:-}" in
    -h | --help)
      show_help
      exit 0
      ;;
    "")
      ;;
    *)
      echo "Error: Unknown argument: $1" >&2
      show_help
      exit 1
      ;;
  esac
}

# ensure_nix_on_path loads the Nix profile when nix is not already on PATH. cron runs jobs with a
# minimal PATH (/usr/bin:/bin) and does not source shell startup files, so neither nix nor the
# node it provides is visible unless the profile script is sourced explicitly.
ensure_nix_on_path() {
  if command -v nix >/dev/null 2>&1; then
    return 0
  fi
  local profile_script
  for profile_script in \
    /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh \
    "${HOME}/.nix-profile/etc/profile.d/nix.sh"; do
    if [[ -f "${profile_script}" ]]; then
      # shellcheck disable=SC1090
      source "${profile_script}"
      return 0
    fi
  done
}

# find_node prints the path to a node binary, checking PATH first and then common
# Homebrew and system install locations that cron's minimal PATH omits.
find_node() {
  local candidate
  if candidate="$(command -v node 2>/dev/null)"; then
    echo "${candidate}"
    return 0
  fi
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -x "${candidate}" ]]; then
      echo "${candidate}"
      return 0
    fi
  done
  return 1
}

run_exercise() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
  local repo_root
  repo_root="$(cd "${script_dir}/../../.." >/dev/null 2>&1 && pwd)"

  # Source environment variables for headless cron execution
  if [[ -f "${repo_root}/.dev/variables.sh" ]]; then
    # shellcheck disable=SC1091,SC1090
    source "${repo_root}/.dev/variables.sh"
  elif [[ -f "${repo_root}/.variables" ]]; then
    # shellcheck disable=SC1091,SC1090
    source "${repo_root}/.variables"
  fi
  if [[ -f "${HOME}/.config/gemini/default" ]]; then
    # shellcheck disable=SC1091,SC1090
    source "${HOME}/.config/gemini/default"
  fi

  cd "${repo_root}"

  ensure_nix_on_path

  # Execute exercise-agents.js directly using Nix if available, otherwise fallback to local node.
  # Flakes are enabled per invocation (as .dev/envrc.sh does) because nix.conf may not enable them.
  if command -v nix >/dev/null 2>&1 && [[ -f "${repo_root}/.dev/flake.nix" ]]; then
    nix --extra-experimental-features 'nix-command flakes' develop "${repo_root}/.dev" \
      -c node "${script_dir}/exercise-agents.js"
  else
    # Fallback to local node if nix is unavailable
    local node_bin
    if ! node_bin="$(find_node)"; then
      echo "Error: node not found on PATH (${PATH}) or in /opt/homebrew/bin or /usr/local/bin." >&2
      echo "Install Nix (for ${repo_root}/.dev/flake.nix) or Node.js, or set PATH in the crontab." >&2
      exit 127
    fi
    "${node_bin}" "${script_dir}/exercise-agents.js"
  fi
}

main() {
  parse_args "$@"
  run_exercise
}

main "$@"

#!/usr/bin/env bash
set -euo pipefail

LABEL="com.whistle.voice-brief"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TEMPLATE_PATH="${SCRIPT_DIR}/${LABEL}.plist.template"
AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${AGENTS_DIR}/${LABEL}.plist"
LOG_DIR="${HOME}/Library/Logs/whistle"
UID_NUM="$(id -u)"

usage() {
  cat <<EOF
Usage: $(basename "$0") [install|uninstall]

Commands:
  install     Render plist from template and load ${LABEL} via launchctl
  uninstall   Unload ${LABEL} and remove ${PLIST_PATH}
EOF
}

escape_sed() {
  printf '%s' "$1" | sed -e 's/[\/&]/\\&/g'
}

do_install() {
  if [[ ! -f "${TEMPLATE_PATH}" ]]; then
    echo "Error: template not found at ${TEMPLATE_PATH}" >&2
    exit 1
  fi

  local bun_bin="${BUN_BIN:-$(command -v bun || true)}"
  if [[ -z "${bun_bin}" ]]; then
    for candidate in "${HOME}/.bun/bin/bun" "/opt/homebrew/bin/bun" "/usr/local/bin/bun"; do
      if [[ -x "${candidate}" ]]; then
        bun_bin="${candidate}"
        break
      fi
    done
  fi
  if [[ -z "${bun_bin}" ]]; then
    echo "Error: bun binary not found. Set BUN_BIN=/path/to/bun and retry." >&2
    exit 1
  fi

  if [[ ! -f "${REPO_DIR}/.env" ]]; then
    echo "Warning: ${REPO_DIR}/.env not found. Copy .env.example to .env and configure API keys." >&2
  fi

  mkdir -p "${AGENTS_DIR}" "${LOG_DIR}"

  local bun_dir
  bun_dir="$(dirname "${bun_bin}")"
  local runtime_path="${bun_dir}:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

  sed \
    -e "s/__BUN_BIN__/$(escape_sed "${bun_bin}")/g" \
    -e "s/__REPO_DIR__/$(escape_sed "${REPO_DIR}")/g" \
    -e "s/__LOG_DIR__/$(escape_sed "${LOG_DIR}")/g" \
    -e "s/__PATH__/$(escape_sed "${runtime_path}")/g" \
    "${TEMPLATE_PATH}" > "${PLIST_PATH}"

  chmod 600 "${PLIST_PATH}"

  launchctl bootout "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/${UID_NUM}" "${PLIST_PATH}"

  echo "Installed and started ${LABEL}"
  echo "  plist : ${PLIST_PATH}"
  echo "  logs  : ${LOG_DIR}/whistle.out.log"
}

do_uninstall() {
  launchctl bootout "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1 || true
  if [[ -f "${PLIST_PATH}" ]]; then
    rm -f "${PLIST_PATH}"
    echo "Unloaded and removed ${PLIST_PATH}"
  else
    echo "LaunchAgent ${LABEL} is not installed (${PLIST_PATH} not found)"
  fi
}

case "${1:-install}" in
  install)
    do_install
    ;;
  uninstall)
    do_uninstall
    ;;
  -h|--help)
    usage
    ;;
  *)
    echo "Unknown command: $1" >&2
    usage >&2
    exit 1
    ;;
esac

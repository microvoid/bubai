#!/usr/bin/env bash
# Deterministic Local `bub` CLI Upgrade & Multi-Bridge Graceful Restart Script.
# Upgrades global `@bubx/cli` (or copies local dist/main.js) and smoothly drains/restarts
# all configured local bridge directories (default: ~/.bubai and ~/.bubai-dev).
set -euo pipefail

VERSION="latest"
LOCAL_DIST=""
BRIDGE_DIRS="${BUB_BRIDGE_DIRS:-$HOME/.bubai,$HOME/.bubai-dev}"
DRAIN_TIMEOUT_MS="${BUB_DRAIN_TIMEOUT_MS:-}"
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: scripts/ops-upgrade-local-bub.sh [options]

Options:
  --version <ver>           Install @bubx/cli@<ver> globally via npm (default: latest)
  --from-local-dist <path>  Copy a local apps/cli/dist/main.js into global @bubx/cli instead of npm
  --dirs <dir1,dir2>        Comma-separated BUBAI_CONFIG_DIR list (default: ~/.bubai,~/.bubai-dev)
  --timeout-ms <ms>         Optional fixed wall-clock drain cap for `bub restart` (default: omit to use activity-aware drain)
  --dry-run                 Show planned upgrade and restart actions without mutating anything
  -h, --help                Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --from-local-dist) LOCAL_DIST="$2"; shift 2 ;;
    --dirs) BRIDGE_DIRS="$2"; shift 2 ;;
    --timeout-ms) DRAIN_TIMEOUT_MS="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

CURRENT_VER="$(bub --version 2>/dev/null || echo 'not-installed')"
echo "[ops-bub] Current global bub version: ${CURRENT_VER}"

if [[ -n "$LOCAL_DIST" ]]; then
  [[ -f "$LOCAL_DIST" ]] || { echo "[ops-bub] ERROR: local dist file not found: $LOCAL_DIST" >&2; exit 1; }
  NPM_GLOBAL_ROOT="$(npm root -g)"
  TARGET_PKG_DIR="${NPM_GLOBAL_ROOT}/@bubx/cli"
  TARGET_MAIN="${TARGET_PKG_DIR}/dist/main.js"
  LOCAL_PKG_JSON="$(cd "$(dirname "$LOCAL_DIST")/.." && pwd)/package.json"
  echo "[ops-bub] Mode: sync local dist ${LOCAL_DIST} -> ${TARGET_MAIN}"
  if [[ -f "$LOCAL_PKG_JSON" ]]; then
    echo "[ops-bub]   also syncing ${LOCAL_PKG_JSON} -> ${TARGET_PKG_DIR}/package.json"
  fi
  if [[ "$DRY_RUN" -eq 0 ]]; then
    [[ -d "$(dirname "$TARGET_MAIN")" ]] || { echo "[ops-bub] ERROR: global @bubx/cli not installed at $TARGET_MAIN" >&2; exit 1; }
    cp "$LOCAL_DIST" "$TARGET_MAIN"
    if [[ -f "$LOCAL_PKG_JSON" ]]; then
      cp "$LOCAL_PKG_JSON" "${TARGET_PKG_DIR}/package.json"
    fi
  fi
else
  echo "[ops-bub] Mode: npm install -g @bubx/cli@${VERSION}"
  if [[ "$DRY_RUN" -eq 0 ]]; then
    npm install -g "@bubx/cli@${VERSION}"
  fi
fi

NEW_VER="$(bub --version 2>/dev/null || echo 'unknown')"
echo "[ops-bub] Active global bub version:  ${NEW_VER}"

IFS=',' read -r -a DIRS <<< "$BRIDGE_DIRS"
for raw_dir in "${DIRS[@]}"; do
  dir="${raw_dir/#\~/$HOME}"
  if [[ ! -f "${dir}/config.json" ]]; then
    echo "[ops-bub] Skipping ${dir} (no config.json)"
    continue
  fi
  echo "[ops-bub] Bridge dir: ${dir}"
  RESTART_ARGS=(restart)
  if [[ -n "$DRAIN_TIMEOUT_MS" ]]; then
    RESTART_ARGS+=(--timeout-ms "$DRAIN_TIMEOUT_MS")
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[ops-bub]   (dry-run) would run: BUBAI_CONFIG_DIR=${dir} bub ${RESTART_ARGS[*]}"
    BUBAI_CONFIG_DIR="$dir" bub status 2>/dev/null || true
  else
    if [[ -n "$DRAIN_TIMEOUT_MS" ]]; then
      echo "[ops-bub]   Restarting with fixed drain timeout (${DRAIN_TIMEOUT_MS}ms)..."
    else
      echo "[ops-bub]   Restarting with activity-aware graceful drain..."
    fi
    BUBAI_CONFIG_DIR="$dir" bub "${RESTART_ARGS[@]}"
    BUBAI_CONFIG_DIR="$dir" bub status
  fi
done

echo "[ops-bub] Done."

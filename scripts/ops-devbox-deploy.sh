#!/usr/bin/env bash
# Deterministic Devbox Deploy Script (replaces repetitive LLM ops turns).
# Syncs a clean detached worktree at <git-ref> (default: origin/main) to devbox,
# preserves remote .data / .env.devbox / bubai-devbox.sh / node_modules,
# builds API + Web + CLI on devbox, restarts the service, and verifies health & assets.
set -euo pipefail

DEVBOX_HOST="${DEVBOX_HOST:-xuxing.ai@10.37.112.91}"
REMOTE_DIR="${REMOTE_DIR:-/home/xuxing.ai/bubai}"
DEVBOX_URL="${DEVBOX_URL:-http://10.37.112.91:4000}"
LOCAL_DEV_CONFIG_DIR="${LOCAL_DEV_CONFIG_DIR:-$HOME/.bubai-dev}"
GIT_REF="origin/main"
DO_FETCH=1
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: scripts/ops-devbox-deploy.sh [options] [git-ref]

Options:
  --host <user@ip>      SSH host (default: xuxing.ai@10.37.112.91)
  --remote-dir <path>   Remote repo directory (default: /home/xuxing.ai/bubai)
  --url <http://...>    Devbox health URL (default: http://10.37.112.91:4000)
  --no-fetch            Skip `git fetch origin` before creating detached worktree
  --dry-run             Print planned steps and verify SSH/git ref without deploying
  -h, --help            Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) DEVBOX_HOST="$2"; shift 2 ;;
    --remote-dir) REMOTE_DIR="$2"; shift 2 ;;
    --url) DEVBOX_URL="$2"; shift 2 ;;
    --no-fetch) DO_FETCH=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "Unknown flag: $1" >&2; usage; exit 1 ;;
    *) GIT_REF="$1"; shift ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"

if [[ "$DO_FETCH" -eq 1 ]]; then
  echo "[ops-devbox] Fetching origin..."
  git -C "$REPO_ROOT" fetch origin --quiet || echo "[ops-devbox] Warning: git fetch failed, continuing with local ref $GIT_REF"
fi

TARGET_SHA="$(git -C "$REPO_ROOT" rev-parse --verify "${GIT_REF}^{commit}")"
SHORT_SHA="$(git -C "$REPO_ROOT" rev-parse --short "$TARGET_SHA")"
echo "[ops-devbox] Target ref: ${GIT_REF} (${SHORT_SHA})"
echo "[ops-devbox] Remote:     ${DEVBOX_HOST}:${REMOTE_DIR} (${DEVBOX_URL})"

echo "[ops-devbox] Checking SSH connectivity..."
if ! ssh -o BatchMode=yes -o ConnectTimeout=8 "$DEVBOX_HOST" "echo ok" >/dev/null 2>&1; then
  echo "[ops-devbox] ERROR: SSH to ${DEVBOX_HOST} failed (Kerberos ticket may be expired — run 'kinit' first)." >&2
  exit 1
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[ops-devbox] Dry-run OK: git ref ${SHORT_SHA} resolved and SSH to ${DEVBOX_HOST} is reachable."
  exit 0
fi

TMP_WT="$(mktemp -d "${TMPDIR:-/tmp}/bubai-devbox-deploy.XXXXXX")"
cleanup() {
  if [[ -d "$TMP_WT" ]]; then
    git -C "$REPO_ROOT" worktree remove --force "$TMP_WT" >/dev/null 2>&1 || rm -rf "$TMP_WT"
  fi
}
trap cleanup EXIT

echo "[ops-devbox] Creating clean detached worktree at ${SHORT_SHA}..."
git -C "$REPO_ROOT" worktree add --detach --quiet "$TMP_WT" "$TARGET_SHA"

echo "[ops-devbox] Syncing clean source tree via rsync (preserving .data, .env*, bubai-devbox.sh, node_modules)..."
rsync -az --delete \
  --exclude='.git' \
  --exclude='.git*' \
  --exclude='node_modules' \
  --exclude='.data' \
  --exclude='.env' \
  --exclude='.env.*' \
  --exclude='bubai-devbox.sh' \
  --exclude='dist' \
  --exclude='.turbo' \
  --exclude='*.log' \
  "$TMP_WT/" "${DEVBOX_HOST}:${REMOTE_DIR}/"

echo "[ops-devbox] Building and restarting on ${DEVBOX_HOST}..."
ssh -o BatchMode=yes "$DEVBOX_HOST" bash -s -- "$REMOTE_DIR" "$SHORT_SHA" <<'REMOTE_EOF'
set -euo pipefail
REMOTE_DIR="$1"
SHORT_SHA="$2"
cd "$REMOTE_DIR"
# Resolve Node toolchain (devbox snapshot toolchain, bubai-devbox.sh NODE_BIN, nvm, bun, local bin)
if [[ -f "./bubai-devbox.sh" ]]; then
  DEVBOX_NODE_BIN="$(sed -n 's/^NODE_BIN=//p' ./bubai-devbox.sh | head -n1 | tr -d '"'\''')"
  if [[ -n "$DEVBOX_NODE_BIN" && -d "$DEVBOX_NODE_BIN" ]]; then
    export PATH="${DEVBOX_NODE_BIN}:${PATH}"
  fi
fi
for candidate in "$HOME"/.devbox-snapshot-hooks/toolchains/node-*/bin "$HOME"/.nvm/versions/node/*/bin; do
  if [[ -d "$candidate" ]]; then
    export PATH="${candidate}:${PATH}"
  fi
done
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:$PATH"
echo "[remote] Node: $(node -v) | pnpm: $(pnpm -v)"
echo "[remote] Installing frozen dependencies..."
pnpm install --frozen-lockfile --prefer-offline
echo "[remote] Building workspace packages + API + Web + CLI..."
pnpm --filter '@bubai/api...' build
pnpm --filter '@bubai/web...' build
pnpm --filter '@bubx/cli...' build
if [[ -x "./bubai-devbox.sh" ]]; then
  echo "[remote] Restarting via ./bubai-devbox.sh restart..."
  ./bubai-devbox.sh restart
else
  echo "[remote] Warning: ./bubai-devbox.sh not found; please restart devbox API manually." >&2
fi
echo "[remote] Deployed SHA ${SHORT_SHA}"
REMOTE_EOF

echo "[ops-devbox] Verifying ${DEVBOX_URL}/healthz..."
HEALTH=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if HEALTH="$(curl -fsS --max-time 5 "${DEVBOX_URL}/healthz" 2>/dev/null)"; then
    break
  fi
  sleep 1
done
if [[ -z "$HEALTH" ]]; then
  echo "[ops-devbox] ERROR: ${DEVBOX_URL}/healthz did not become healthy." >&2
  exit 1
fi
echo "[ops-devbox] /healthz => ${HEALTH}"

INDEX_HTML="$(curl -fsS --max-time 5 "${DEVBOX_URL}/")"
ASSET_PATH="$(printf '%s' "$INDEX_HTML" | grep -oE '/assets/index-[A-Za-z0-9_-]+\.js' | head -n1 || true)"
if [[ -n "$ASSET_PATH" ]]; then
  STATUS="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "${DEVBOX_URL}${ASSET_PATH}")"
  echo "[ops-devbox] Web entry ${ASSET_PATH} => HTTP ${STATUS}"
  [[ "$STATUS" == "200" ]] || { echo "[ops-devbox] ERROR: Web entry asset returned HTTP ${STATUS}" >&2; exit 1; }
fi

if command -v bub >/dev/null 2>&1 && [[ -f "${LOCAL_DEV_CONFIG_DIR}/config.json" ]]; then
  echo "[ops-devbox] Local dev bridge status (${LOCAL_DEV_CONFIG_DIR}):"
  BUBAI_CONFIG_DIR="$LOCAL_DEV_CONFIG_DIR" bub status || true
fi

echo "[ops-devbox] Deploy complete (${SHORT_SHA})."

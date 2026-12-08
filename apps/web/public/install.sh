#!/usr/bin/env bash
set -euo pipefail

# BubAI CLI one-line installer & local Agent setup script.
# Compatible with macOS, Linux, and WSL. Never invokes sudo automatically.

DEFAULT_SERVER_URL="https://bubai.app"
SERVER_URL="${BUBAI_URL:-$DEFAULT_SERVER_URL}"
CLI_VERSION="${BUBAI_CLI_VERSION:-latest}"
NO_SETUP="${BUBAI_NO_SETUP:-0}"

TARGET_CWD=""
CLI_FILTER=""
PERMISSION_MODE=""
COMMUNITY_REF=""
YES_MODE=0
NO_START=0
DRY_RUN=0

ORIGINAL_PATH="${PATH:-}"

log() {
  printf '%s\n' "$*"
}

warn() {
  printf 'Warning: %s\n' "$*" >&2
}

err() {
  printf 'Error: %s\n' "$*" >&2
}

print_usage() {
  cat <<'EOF'
BubAI CLI Installer & Local Agent Setup

Usage:
  curl -fsSL https://bubai.app/install.sh | bash
  curl -fsSL https://bubai.app/install.sh | bash -s -- [options]

Options:
  --server <url>          BubAI server URL (default: $BUBAI_URL or https://bubai.app)
  --cwd <dir>             Default working directory for configured local Agents
  --cli <id1,id2>         Comma-separated list of Agent CLIs to configure
  --permission <mode>     Permission mode: read-only | workspace-write | full-access
  --community <ref>       Community name, slug, or id to activate
  -y, --yes               Run non-interactively and accept defaults
  --no-start              Configure Agents without starting the local bridge daemon
  --dry-run               Print detected environment and planned actions without making changes
  --version <ver>         Install a specific @bubx/cli version (default: latest)
  -h, --help              Show this help message

Environment variables:
  BUBAI_URL               Default BubAI server URL
  BUBAI_CLI_VERSION       Default @bubx/cli version to install (default: latest)
  BUBAI_NO_SETUP=1        Install @bubx/cli only and skip automatic Agent setup
EOF
}

require_value() {
  local flag="$1"
  local remaining="$2"
  if [ "$remaining" -lt 2 ]; then
    err "Missing value for ${flag}"
    exit 1
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --server)
      require_value "$1" "$#"
      SERVER_URL="$2"
      shift 2
      ;;
    --server=*)
      SERVER_URL="${1#*=}"
      shift
      ;;
    --cwd)
      require_value "$1" "$#"
      TARGET_CWD="$2"
      shift 2
      ;;
    --cwd=*)
      TARGET_CWD="${1#*=}"
      shift
      ;;
    --cli)
      require_value "$1" "$#"
      CLI_FILTER="$2"
      shift 2
      ;;
    --cli=*)
      CLI_FILTER="${1#*=}"
      shift
      ;;
    --permission)
      require_value "$1" "$#"
      PERMISSION_MODE="$2"
      shift 2
      ;;
    --permission=*)
      PERMISSION_MODE="${1#*=}"
      shift
      ;;
    --community)
      require_value "$1" "$#"
      COMMUNITY_REF="$2"
      shift 2
      ;;
    --community=*)
      COMMUNITY_REF="${1#*=}"
      shift
      ;;
    --version)
      require_value "$1" "$#"
      CLI_VERSION="$2"
      shift 2
      ;;
    --version=*)
      CLI_VERSION="${1#*=}"
      shift
      ;;
    -y|--yes)
      YES_MODE=1
      shift
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      err "Unknown option: $1"
      print_usage >&2
      exit 1
      ;;
  esac
done

# Trim trailing slash from SERVER_URL
SERVER_URL="${SERVER_URL%/}"
if [ -z "$SERVER_URL" ]; then
  SERVER_URL="$DEFAULT_SERVER_URL"
fi

if [ -n "$PERMISSION_MODE" ]; then
  case "$PERMISSION_MODE" in
    read-only|workspace-write|full-access) ;;
    *)
      err "Invalid --permission value: ${PERMISSION_MODE} (expected read-only, workspace-write, or full-access)"
      exit 1
      ;;
  esac
fi

node_major_of() {
  local node_bin="$1"
  local raw
  raw="$("$node_bin" -v 2>/dev/null || true)"
  raw="${raw#v}"
  local major="${raw%%.*}"
  case "$major" in
    ''|*[!0-9]*) printf '0\n' ;;
    *) printf '%s\n' "$major" ;;
  esac
}

dir_has_node22() {
  local dir="$1"
  [ -d "$dir" ] || return 1
  [ -x "$dir/node" ] || return 1
  [ -x "$dir/npm" ] || return 1
  local major
  major="$(node_major_of "$dir/node")"
  [ "$major" -ge 22 ]
}

prepend_path_dir() {
  local dir="$1"
  case ":$PATH:" in
    *":$dir:"*) ;;
    *) export PATH="$dir:$PATH" ;;
  esac
}

print_node_install_instructions() {
  local os_name
  os_name="$(uname -s 2>/dev/null || echo unknown)"
  err "Node.js >= 22 and npm are required to install and run BubAI CLI (@bubx/cli)."
  log ""
  if [ "$os_name" = "Darwin" ]; then
    log "Install Node.js 22+ on macOS:"
    log "  1. Homebrew:  brew install node@22"
    log "  2. nvm:       curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && nvm install 22"
    log "  3. Official:  https://nodejs.org/"
  else
    log "Install Node.js 22+ on Linux / WSL:"
    log "  1. nvm:       curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && nvm install 22"
    log "  2. fnm:       curl -fsSL https://fnm.vercel.app/install | bash && fnm install 22"
    log "  3. Official:  https://nodejs.org/"
  fi
  log ""
  log "After installing Node.js 22+, re-run this installer."
}

ensure_node_and_npm() {
  local current_node=""
  local current_npm=""
  current_node="$(command -v node 2>/dev/null || true)"
  current_npm="$(command -v npm 2>/dev/null || true)"

  if [ -n "$current_node" ] && [ -n "$current_npm" ]; then
    if [ "$(node_major_of "$current_node")" -ge 22 ]; then
      return 0
    fi
  fi

  local found_dir=""
  local ver_dir

  # Probe nvm versions (newest first)
  if [ -d "${HOME:-}/.nvm/versions/node" ]; then
    for ver_dir in $(ls -1r "${HOME}/.nvm/versions/node" 2>/dev/null || true); do
      if dir_has_node22 "${HOME}/.nvm/versions/node/${ver_dir}/bin"; then
        found_dir="${HOME}/.nvm/versions/node/${ver_dir}/bin"
        break
      fi
    done
  fi

  # Probe fnm versions (macOS & Linux locations)
  if [ -z "$found_dir" ]; then
    local fnm_root
    for fnm_root in \
      "${HOME:-}/.fnm/node-versions" \
      "${HOME:-}/.local/share/fnm/node-versions" \
      "${HOME:-}/Library/Application Support/fnm/node-versions"; do
      if [ -d "$fnm_root" ]; then
        for ver_dir in $(ls -1r "$fnm_root" 2>/dev/null || true); do
          if dir_has_node22 "${fnm_root}/${ver_dir}/installation/bin"; then
            found_dir="${fnm_root}/${ver_dir}/installation/bin"
            break 2
          fi
        done
      fi
    done
  fi

  # Probe Volta, mise, asdf, Homebrew, and standard local bins
  if [ -z "$found_dir" ]; then
    local cand
    for cand in \
      "${HOME:-}/.volta/bin" \
      "${HOME:-}/.local/share/mise/shims" \
      "${HOME:-}/.mise/shims" \
      "${HOME:-}/.asdf/shims" \
      "/opt/homebrew/opt/node@22/bin" \
      "/opt/homebrew/bin" \
      "/usr/local/opt/node@22/bin" \
      "/usr/local/bin"; do
      if dir_has_node22 "$cand"; then
        found_dir="$cand"
        break
      fi
    done
  fi

  if [ -n "$found_dir" ]; then
    prepend_path_dir "$found_dir"
    log "Using Node.js $(node -v) from ${found_dir}"
    return 0
  fi

  print_node_install_instructions
  exit 1
}

is_prefix_writable() {
  local prefix="$1"
  [ -n "$prefix" ] || return 1
  local nm_dir="$prefix/lib/node_modules"
  local bin_dir="$prefix/bin"
  local nm_ok=0
  local bin_ok=0

  if [ -d "$nm_dir" ]; then
    [ -w "$nm_dir" ] && nm_ok=1
  elif [ -d "$prefix/lib" ]; then
    [ -w "$prefix/lib" ] && nm_ok=1
  elif [ -d "$prefix" ]; then
    [ -w "$prefix" ] && nm_ok=1
  fi

  if [ -d "$bin_dir" ]; then
    [ -w "$bin_dir" ] && bin_ok=1
  elif [ -d "$prefix" ]; then
    [ -w "$prefix" ] && bin_ok=1
  fi

  [ "$nm_ok" -eq 1 ] && [ "$bin_ok" -eq 1 ]
}

detect_local_clis_csv() {
  local found=()
  local os_name
  os_name="$(uname -s 2>/dev/null || echo unknown)"

  if command -v claude >/dev/null 2>&1; then found+=("claude"); fi
  if command -v codex >/dev/null 2>&1; then
    found+=("codex-app")
  elif [ "$os_name" = "Darwin" ] && [ -x "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex" ]; then
    found+=("codex-app")
  fi
  if command -v agy >/dev/null 2>&1; then found+=("antigravity"); fi
  if command -v cursor-agent >/dev/null 2>&1; then found+=("cursor"); fi
  if command -v grok >/dev/null 2>&1; then found+=("grok"); fi
  if command -v opencode >/dev/null 2>&1; then found+=("opencode"); fi
  if command -v opencode2 >/dev/null 2>&1; then found+=("opencode2"); fi
  if command -v kimi >/dev/null 2>&1; then found+=("kimi"); fi
  if command -v copilot >/dev/null 2>&1; then found+=("copilot"); fi
  if command -v kiro-cli >/dev/null 2>&1; then found+=("kiro-cli"); fi
  if command -v hermes >/dev/null 2>&1; then found+=("hermes"); fi
  if command -v mcode >/dev/null 2>&1; then found+=("minimax"); fi
  if command -v mimo >/dev/null 2>&1; then found+=("mimocode"); fi
  if command -v pi >/dev/null 2>&1; then found+=("pi"); fi
  if command -v omp >/dev/null 2>&1; then found+=("oh-my-pi"); fi
  if command -v dsh >/dev/null 2>&1; then found+=("dsh"); fi

  if [ "${#found[@]}" -eq 0 ]; then
    return 0
  fi
  local IFS=","
  printf '%s' "${found[*]}"
}

resolve_bub_bin() {
  local install_prefix="$1"
  local candidate=""
  candidate="$(command -v bub 2>/dev/null || true)"
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    printf '%s\n' "$candidate"
    return 0
  fi
  if [ -n "$install_prefix" ] && [ -x "${install_prefix}/bin/bub" ]; then
    printf '%s\n' "${install_prefix}/bin/bub"
    return 0
  fi
  local npm_prefix
  npm_prefix="$(npm prefix -g 2>/dev/null || true)"
  if [ -n "$npm_prefix" ] && [ -x "${npm_prefix}/bin/bub" ]; then
    printf '%s\n' "${npm_prefix}/bin/bub"
    return 0
  fi
  if [ -x "${HOME:-}/.local/bin/bub" ]; then
    printf '%s\n' "${HOME}/.local/bin/bub"
    return 0
  fi
  return 1
}

run_with_tty_if_available() {
  if [ ! -t 0 ] && [ -r /dev/tty ] && [ -w /dev/tty ]; then
    "$@" < /dev/tty
  else
    "$@"
  fi
}

run_legacy_setup_fallback() {
  local bub_bin="$1"
  local setup_cwd="${TARGET_CWD:-$(pwd)}"
  local setup_perm="${PERMISSION_MODE:-workspace-write}"

  log "Configuring local Agent(s) via legacy CLI workflow..."

  # 1. Check whether server requires authentication
  local auth_required="true"
  auth_required="$(
    BUBAI_CHECK_URL="${SERVER_URL}/api/instance?authOnly=1" node -e '
      const url = process.env.BUBAI_CHECK_URL;
      fetch(url, { signal: AbortSignal.timeout(10000) })
        .then((r) => (r.ok ? r.json() : {}))
        .then((d) => process.stdout.write(d && d.authRequired === false ? "false" : "true"))
        .catch(() => process.stdout.write("true"));
    ' 2>/dev/null || echo "true"
  )"

  if [ "$auth_required" = "false" ]; then
    "$bub_bin" config set --server "$SERVER_URL"
  else
    local already_authed=0
    if "$bub_bin" community list --server "$SERVER_URL" --json >/dev/null 2>&1; then
      already_authed=1
    elif "$bub_bin" agent list --server "$SERVER_URL" --json >/dev/null 2>&1; then
      already_authed=1
    fi

    if [ "$already_authed" -eq 0 ]; then
      local login_args=("login" "--server" "$SERVER_URL")
      if [ -n "$COMMUNITY_REF" ]; then
        login_args+=("--community" "$COMMUNITY_REF")
      fi
      run_with_tty_if_available "$bub_bin" "${login_args[@]}"
    else
      log "Already authenticated with ${SERVER_URL}."
      if [ -n "$COMMUNITY_REF" ]; then
        "$bub_bin" community use "$COMMUNITY_REF" --server "$SERVER_URL" || true
      fi
    fi
  fi

  # 2. Scan locally installed CLIs (or use explicit --cli)
  local selected_csv="$CLI_FILTER"
  if [ -z "$selected_csv" ]; then
    selected_csv="$(detect_local_clis_csv)"
  fi

  if [ -z "$selected_csv" ]; then
    log ""
    log "No supported local Agent CLI was detected on your PATH."
    log "Install Claude Code, Codex, Antigravity, Cursor Agent, or OpenCode, then re-run:"
    log "  bub setup --server ${SERVER_URL}"
    exit 1
  fi

  if [ "$NO_START" -eq 1 ]; then
    warn "This installed @bubx/cli version does not support --no-start; proceeding with 'bub agent add'."
  fi

  # 3. Register and connect detected CLIs
  local add_args=(
    "agent" "add"
    "--cli" "$selected_csv"
    "--cwd" "$setup_cwd"
    "--permission" "$setup_perm"
    "--server" "$SERVER_URL"
  )
  if [ -n "$COMMUNITY_REF" ]; then
    add_args+=("--community" "$COMMUNITY_REF")
  fi
  "$bub_bin" "${add_args[@]}"

  # 4. Print final status and workspace link
  log ""
  "$bub_bin" status --server "$SERVER_URL" || true
  log "Workspace: ${SERVER_URL}/app"
}

main() {
  ensure_node_and_npm

  local node_ver
  local npm_ver
  node_ver="$(node -v)"
  npm_ver="$(npm -v)"
  local pkg_spec="@bubx/cli@${CLI_VERSION}"
  local global_prefix
  global_prefix="$(npm prefix -g 2>/dev/null || true)"
  local use_local_prefix=0
  local install_prefix="$global_prefix"

  if ! is_prefix_writable "$global_prefix"; then
    use_local_prefix=1
    install_prefix="${HOME}/.local"
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    local detected_csv
    detected_csv="${CLI_FILTER:-$(detect_local_clis_csv)}"
    log "[dry-run] BubAI CLI install & setup plan (no changes will be made)"
    log "  Node.js:        ${node_ver} ($(command -v node))"
    log "  npm:            ${npm_ver} ($(command -v npm))"
    log "  Package:        ${pkg_spec}"
    log "  Server:         ${SERVER_URL}"
    if [ "$use_local_prefix" -eq 1 ]; then
      log "  Install cmd:    NPM_CONFIG_PREFIX=\"${install_prefix}\" npm install -g ${pkg_spec}"
    else
      log "  Install cmd:    npm install -g ${pkg_spec}"
    fi
    log "  Detected CLIs:  ${detected_csv:-none}"
    if [ "$NO_SETUP" = "1" ] || [ "$NO_SETUP" = "true" ]; then
      log "  Setup step:     skipped (BUBAI_NO_SETUP=${NO_SETUP})"
    else
      local preview_cmd="bub setup --server ${SERVER_URL}"
      [ -n "$TARGET_CWD" ] && preview_cmd="${preview_cmd} --cwd ${TARGET_CWD}"
      [ -n "$CLI_FILTER" ] && preview_cmd="${preview_cmd} --cli ${CLI_FILTER}"
      [ -n "$PERMISSION_MODE" ] && preview_cmd="${preview_cmd} --permission ${PERMISSION_MODE}"
      [ -n "$COMMUNITY_REF" ] && preview_cmd="${preview_cmd} --community ${COMMUNITY_REF}"
      [ "$YES_MODE" -eq 1 ] && preview_cmd="${preview_cmd} --yes"
      [ "$NO_START" -eq 1 ] && preview_cmd="${preview_cmd} --no-start"
      log "  Setup cmd:      ${preview_cmd}"
    fi
    return 0
  fi

  log "Installing ${pkg_spec} (Node ${node_ver}, npm ${npm_ver})..."
  if [ "$use_local_prefix" -eq 1 ]; then
    log "Global npm prefix (${global_prefix:-unknown}) is not writable; installing to ${install_prefix} without sudo."
    mkdir -p "${install_prefix}/bin" "${install_prefix}/lib/node_modules"
    NPM_CONFIG_PREFIX="$install_prefix" npm install -g "$pkg_spec"
    prepend_path_dir "${install_prefix}/bin"
  else
    npm install -g "$pkg_spec"
    if [ -n "$global_prefix" ] && [ -d "${global_prefix}/bin" ]; then
      prepend_path_dir "${global_prefix}/bin"
    fi
  fi

  local bub_bin=""
  if ! bub_bin="$(resolve_bub_bin "$install_prefix")"; then
    err "Installed ${pkg_spec}, but could not locate the 'bub' executable."
    exit 1
  fi

  log "Installed BubAI CLI at ${bub_bin} ($("$bub_bin" --version 2>/dev/null || echo unknown))."

  if [ "$use_local_prefix" -eq 1 ]; then
    case ":${ORIGINAL_PATH}:" in
      *":${install_prefix}/bin:"*) ;;
      *)
        log ""
        log "Note: Add ${install_prefix}/bin to your PATH to run 'bub' in future shells:"
        log "  export PATH=\"\$HOME/.local/bin:\$PATH\""
        ;;
    esac
  fi

  if [ "$NO_SETUP" = "1" ] || [ "$NO_SETUP" = "true" ]; then
    log "Skipping local Agent setup because BUBAI_NO_SETUP=${NO_SETUP}."
    return 0
  fi

  log ""
  if "$bub_bin" --help 2>/dev/null | grep -Eq '(^|[[:space:]])bub[[:space:]]+setup([[:space:]]|$)'; then
    local setup_args=("--server" "$SERVER_URL")
    [ -n "$TARGET_CWD" ] && setup_args+=("--cwd" "$TARGET_CWD")
    [ -n "$CLI_FILTER" ] && setup_args+=("--cli" "$CLI_FILTER")
    [ -n "$PERMISSION_MODE" ] && setup_args+=("--permission" "$PERMISSION_MODE")
    [ -n "$COMMUNITY_REF" ] && setup_args+=("--community" "$COMMUNITY_REF")
    [ "$NO_START" -eq 1 ] && setup_args+=("--no-start")

    if [ "$YES_MODE" -eq 1 ]; then
      setup_args+=("--yes")
      "$bub_bin" setup "${setup_args[@]}"
    elif [ -t 0 ]; then
      "$bub_bin" setup "${setup_args[@]}"
    elif [ -r /dev/tty ] && [ -w /dev/tty ]; then
      "$bub_bin" setup "${setup_args[@]}" < /dev/tty
    else
      setup_args+=("--yes")
      "$bub_bin" setup "${setup_args[@]}"
    fi
  else
    run_legacy_setup_fallback "$bub_bin"
  fi
}

main

#!/usr/bin/env bash
# Find the Python interpreter that can import preinstalled codemagic-cli-tools
# (usually the same one that runs app-store-connect, often a pipx venv).
# Prints that interpreter path to stdout. Diagnostics go to stderr. Never prints
# credential values.
set -eu

can_import() {
  local py="$1"
  [ -n "$py" ] && [ -x "$py" ] && "$py" -c "import codemagic.apple.app_store_connect" >/dev/null 2>&1
}

log() { echo "$*" >&2; }

try_python() {
  local py="$1"
  local how="$2"
  if can_import "$py"; then
    log "asc python: $py ($how)"
    echo "$py"
    return 0
  fi
  return 1
}

realpath_of() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c "import os,sys; print(os.path.realpath(sys.argv[1]))" "$1" 2>/dev/null || printf '%s\n' "$1"
  else
    printf '%s\n' "$1"
  fi
}

if command -v app-store-connect >/dev/null 2>&1; then
  ASC_BIN=$(command -v app-store-connect)
  log "app-store-connect: $ASC_BIN"
  ASC_REAL=$(realpath_of "$ASC_BIN")
  if [ "$ASC_REAL" != "$ASC_BIN" ]; then
    log "app-store-connect realpath: $ASC_REAL"
  fi
  DIR=$(dirname "$ASC_REAL")
  HEAD=""
  if [ -f "$ASC_REAL" ]; then
    HEAD=$(head -n 1 "$ASC_REAL" 2>/dev/null || true)
    case "$HEAD" in
      \#!*) log "shebang: $HEAD" ;;
      *) log "shebang: (not a text script)" ;;
    esac
  fi
  for C in "$DIR/python" "$DIR/python3"; do
    try_python "$C" "same bin dir as app-store-connect" && exit 0
  done
  case "$HEAD" in
    \#!*)
      first=$(printf '%s\n' "$HEAD" | awk '{print substr($1,3)}')
      second=$(printf '%s\n' "$HEAD" | awk '{print $2}')
      if [ "$(basename "$first")" = "env" ] && [ -n "${second:-}" ]; then
        ENV_PY=$(command -v "$second" || true)
        if [ -n "$ENV_PY" ]; then
          try_python "$ENV_PY" "shebang /usr/bin/env $second" && exit 0
        fi
      elif [ -n "$first" ]; then
        try_python "$first" "shebang" && exit 0
      fi
      ;;
  esac
  # pipx / console-script shims sometimes exec a venv python on line 2.
  if [ -f "$ASC_REAL" ]; then
    while IFS= read -r line; do
      case "$line" in
        *"/bin/python"*|*"bin/python3"*)
          cand=$(printf '%s\n' "$line" | awk '{
            for (i=1;i<=NF;i++) {
              gsub(/["'"'"']/, "", $i)
              if ($i ~ /\/bin\/python/) { print $i; exit }
            }
          }')
          if [ -n "$cand" ]; then
            try_python "$cand" "path extracted from app-store-connect shim" && exit 0
          fi
          ;;
      esac
    done < <(head -n 15 "$ASC_REAL" 2>/dev/null || true)
  fi
else
  log "app-store-connect is not on PATH"
fi

if command -v pipx >/dev/null 2>&1; then
  log "pipx is on PATH"
  VENVS=$(pipx environment --value PIPX_LOCAL_VENVS 2>/dev/null || true)
  if [ -z "$VENVS" ]; then
    VENVS="${PIPX_HOME:-$HOME/.local/pipx}/venvs"
  fi
  for pkg in codemagic-cli-tools codemagic_cli_tools; do
    for C in "$VENVS/$pkg/bin/python" "$VENVS/$pkg/bin/python3"; do
      try_python "$C" "pipx venv $pkg" && exit 0
    done
  done
fi

for C in python3 python; do
  if command -v "$C" >/dev/null 2>&1; then
    try_python "$(command -v "$C")" "PATH $C" && exit 0
  fi
done

log "codemagic is not importable yet; installing codemagic-cli-tools with pip --user"
install_ok=0
if command -v python3 >/dev/null 2>&1 && python3 -m pip install --user --quiet 'codemagic-cli-tools' >&2; then
  install_ok=1
elif command -v pip3 >/dev/null 2>&1 && pip3 install --user --quiet 'codemagic-cli-tools' >&2; then
  install_ok=1
elif command -v python >/dev/null 2>&1 && python -m pip install --user --quiet 'codemagic-cli-tools' >&2; then
  install_ok=1
fi
if [ "$install_ok" -eq 1 ]; then
  for C in python3 python; do
    if command -v "$C" >/dev/null 2>&1; then
      try_python "$(command -v "$C")" "after pip --user" && exit 0
    fi
  done
fi

log "FAILED: could not find a Python interpreter that can import codemagic.apple.app_store_connect"
exit 1

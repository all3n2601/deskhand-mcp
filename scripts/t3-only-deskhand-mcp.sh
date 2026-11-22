#!/bin/sh

# T3's provider launcher invokes this wrapper directly. Refuse accidental
# launches from Codex or any other host, even if the path is copied elsewhere.

server_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
server="$server_dir/macos/.build/release/deskhand"

inside_t3=false
if [ -n "${T3CODE_THREAD_ID:-}" ] || [ -n "${T3CODE_CLI_PATH:-}" ]; then
  inside_t3=true
else
  ancestor=$PPID
  depth=0
  while [ "$ancestor" -gt 1 ] 2>/dev/null && [ "$depth" -lt 12 ]; do
    ancestor_command=$(ps -p "$ancestor" -o command= 2>/dev/null || true)
    case "$ancestor_command" in
      *"/Applications/T3 Code (Beta).app/"*|*"T3 Code (Beta)"*)
        inside_t3=true
        break
        ;;
    esac
    next_ancestor=$(ps -p "$ancestor" -o ppid= 2>/dev/null | tr -d ' ')
    if [ -z "$next_ancestor" ] || [ "$next_ancestor" = "$ancestor" ]; then
      break
    fi
    ancestor=$next_ancestor
    depth=$((depth + 1))
  done
fi

if [ "$inside_t3" != true ]; then
  echo "deskhand is restricted to sessions launched by T3 Code" >&2
  exit 78
fi

if [ ! -x "$server" ]; then
  echo "deskhand binary is missing: $server" >&2
  exit 69
fi

exec "$server" broker-adapter "$@"

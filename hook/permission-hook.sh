#!/bin/sh
set -u
umask 077
mode="${1:-}"
terminal="${HC_TERMINAL_ID:-}"
skip() { cat >/dev/null; exit 0; }
case "$terminal" in "" | *[!a-z0-9]*) skip ;; esac
[ "${#terminal}" -le 16 ] || skip
dir="${POSTBOX_PENDING_DIR:-${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/postbox-pending}"
case "$mode" in
  record) mkdir -p -m 700 "$dir" 2>/dev/null || skip ;;
  *) skip ;;
esac
POSTBOX_PENDING_DIR="$dir" exec /usr/bin/python3 -I "$(dirname "$0")/permission_hook.py" "$mode" "$terminal"

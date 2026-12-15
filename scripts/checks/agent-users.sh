#!/bin/sh
# CAP_KILL, CAP_SETGID and CAP_SETUID are bits 5, 6 and 7 of CapEff.
set -eu

available() {
  [ "$(id -u)" = 0 ] || return 1
  grep -Eq '^CapEff:[[:space:]]+[[:xdigit:]]*[eEfF][[:xdigit:]]$' /proc/self/status || return 1
  # The four UIDs may span multiple mappings.
  for uid in 61000 61001 61002 61003; do
    mapped=no
    while read -r start outside length; do
      [ -n "$outside" ] || return 1
      if [ "$uid" -ge "$start" ] && [ "$uid" -lt "$((start + length))" ]; then
        mapped=yes
        break
      fi
    done </proc/self/uid_map
    [ "$mapped" = yes ] || return 1
  done
}

if available; then
  echo available
else
  echo unavailable
fi

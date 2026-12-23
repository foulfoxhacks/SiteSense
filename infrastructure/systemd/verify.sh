#!/bin/bash
# Read-only checks of the systemd units: `systemd-analyze verify` on copies in a temporary folder
# (nothing is installed or started), for the main unit and two worker instances, and
# `systemd-analyze security` against a maximum exposure score.
#   infrastructure/systemd/verify.sh [--node <path>]
# --node replaces `node` in ExecStart for hosts without Node.js (verify checks that the command exists).
set -u
here="$(cd "$(dirname "$0")" && pwd)"
node_sub=""
[ "${1:-}" = "--node" ] && node_sub="$2"
max_exposure="${SITESENSE_MAX_EXPOSURE:-4.5}"
d="$(mktemp -d)"
trap 'rm -rf "$d"' EXIT
cp "$here"/*.service "$d/"
chmod 644 "$d"/*.service
[ -n "$node_sub" ] && sed -i "s#^ExecStart=node #ExecStart=$node_sub #" "$d"/*.service
cp "$d/sitesense-worker@.service" "$d/sitesense-worker@1.service"
cp "$d/sitesense-worker@.service" "$d/sitesense-worker@9.service"
systemd-analyze --version | head -n 1
rc=0
for u in sitesense.service sitesense-worker@1.service sitesense-worker@9.service; do
  all="$(systemd-analyze verify "$d/$u" 2>&1)"; r=$?
  # Messages about the host's own unit files (for example a distribution unit using a removed
  # option) are shown but are not ours to fix; any other output is treated as a problem, because
  # verify exits 0 on some warnings.
  host="$(printf '%s\n' "$all" | grep -E '^(/usr/lib|/lib|/etc|/run)/systemd/' || true)"
  out="$(printf '%s\n' "$all" | grep -vE '^(/usr/lib|/lib|/etc|/run)/systemd/' | sed '/^$/d' || true)"
  [ -n "$host" ] && printf 'note (host unit, ignored): %s\n' "$host" | sort -u
  if [ $r -ne 0 ] || [ -n "$out" ]; then echo "FAIL verify $u"; echo "$out"; rc=1; else echo "PASS verify $u"; fi
done
for u in sitesense.service sitesense-worker@1.service; do
  score="$(systemd-analyze security --offline=true "$d/$u" 2>&1 | sed -n 's/.*Overall exposure level for [^:]*: \([0-9.]*\).*/\1/p')"
  if [ -z "$score" ]; then echo "FAIL security $u: no score"; rc=1
  elif awk -v s="$score" -v m="$max_exposure" 'BEGIN { exit !(s <= m) }'; then echo "PASS security $u: exposure $score (max $max_exposure)"
  else echo "FAIL security $u: exposure $score > $max_exposure"; rc=1; fi
done
exit $rc

#!/usr/bin/env bash
set -u
cd /media/Development/AI/manifold
WS=w9
MAIN=w9:t1
MODEL=deepseek/deepseek-flash
TEST=tests/live/11-full-power
BUDGET=${BUDGET:-1200}
FAILED=""

clean_tabs() {
  for t in $(herdr tab list 2>&1 | python3 -c "import json,sys; print(' '.join(x['tab_id'] for x in json.load(sys.stdin)['result']['tabs'] if x['workspace_id']=='$WS' and x['tab_id']!='$MAIN'))"); do
    herdr tab close "$t" >/dev/null 2>&1
  done
  for _ in $(seq 1 30); do
    [ "$(bash tests/live/fds.sh | wc -l)" = "0" ] && return 0
    sleep 0.5
  done
  echo "WARN panes still hold a root"
}
new_tab() {
  local out
  out=$(herdr tab create --workspace $WS --label "$1" --no-focus --cwd "$2" --env "$3" 2>&1)
  echo "$out" | python3 -c "import json,sys; print(json.load(sys.stdin)['result']['root_pane']['pane_id'])"
}
wait_ready() {
  for _ in $(seq 1 120); do
    sleep 0.5
    r=$(herdr agent get "$1" 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin)['result']['agent']; print('1' if d.get('interactive_ready') else '')" 2>/dev/null)
    [ "$r" = "1" ] && return 0
  done
  return 1
}
wait_manifold() {
  local n=0
  while [ "$n" -lt 160 ]; do
    sleep 0.5; n=$((n+1))
    herdr agent read "$1" 2>/dev/null | grep -q 'Manifold ·' && return 0
  done
  return 1
}
ask() { herdr agent prompt "$1" "$2" >/dev/null 2>&1; }
snap() {
  herdr tab list > "$ROOT/evidence/tabs-$1.json" 2>&1
  herdr agent list > "$ROOT/evidence/agents-$1.json" 2>&1
}
count_launched() {
  herdr agent list 2>/dev/null | python3 -c "import json,sys; a=json.load(sys.stdin)['result']['agents']; print(len([x for x in a if x.get('workspace_id')=='w9' and (x.get('name') or '').startswith(('t11-lead','team-'))]))" 2>/dev/null || echo 0
}

echo '== 11 full-power'
clean_tabs
if ! timeout 2 bash -c 'cat < /dev/null > /dev/tcp/127.0.0.1/4222'; then
  echo 'ABORT broker 127.0.0.1:4222 is not reachable'; exit 1
fi
if ! herdr workspace list | grep -q '"workspace_id":"w9"'; then
  echo 'ABORT herdr workspace w9 not found'; exit 1
fi
rm -rf /tmp/manifold-live/11-full-power
node --experimental-strip-types "$TEST/prepare.ts" > "$TEST/prepare.json" 2>&1 || { cat "$TEST/prepare.json"; exit 1; }
ROOT="$PWD/$TEST/root"
EVIDENCE="$ROOT/evidence"
mkdir -p "$EVIDENCE"
P=$(new_tab live-11 "$ROOT" MANIFOLD_NATS_SERVERS=nats://127.0.0.1:4222)
herdr agent start t11-lead --kind pi --pane "$P" --timeout 180000 -- --model "$MODEL" --thinking high \
  --manifold-agent lead --manifold-root "$ROOT" --session-dir "$ROOT/.pi/manifold/sessions/lead" >/dev/null 2>&1
if ! wait_ready "$P"; then echo 'ABORT lead pane not interactive'; herdr agent read "$P" > "$EVIDENCE/lead-start.log" 2>&1; clean_tabs; exit 1; fi
if ! wait_manifold "$P"; then echo 'ABORT lead did not activate'; herdr agent read "$P" > "$EVIDENCE/lead-start.log" 2>&1; clean_tabs; exit 1; fi
snap initial
PROMPT=$(sed -e "s|__ROOT__|$ROOT|g" -e "s|__REPO__|$ROOT/repo|g" -e "s|__ISSUES__|$ROOT/issues|g" "$TEST/operator-lead.txt")
ask "$P" "$PROMPT"
START=$(date +%s)
ALL=0
SCALED=0
DONE=0
while :; do
  sleep 10
  N=$(count_launched)
  if [ "$N" -ge 13 ] && [ "$ALL" = 0 ]; then snap all; ALL=1; fi
  if [ "$N" -ge 17 ] && [ "$SCALED" = 0 ]; then snap scaled; SCALED=1; fi
  if [ -f "$EVIDENCE/lead-done" ]; then DONE=1; break; fi
  NOW=$(date +%s)
  if [ $((NOW - START)) -ge "$BUDGET" ]; then
    ask "$P" "LIVE-11 time budget reached. Stop new work now, print LIVE-11-DONE with the compact report, then run: touch $ROOT/evidence/lead-done"
    sleep 45
    break
  fi
done
snap final
herdr agent list 2>/dev/null | python3 -c "import json,sys; a=json.load(sys.stdin)['result']['agents']; [print(x['pane_id']+'\t'+(x.get('name') or 'unnamed')) for x in a if x.get('workspace_id')=='w9' and (x.get('name') or '').startswith(('t11-lead','team-'))]" > "$EVIDENCE/panes.txt" 2>/dev/null || true
while IFS=$'\t' read -r pane name; do
  [ -n "$pane" ] || continue
  safe=$(printf '%s' "$name" | tr -c 'A-Za-z0-9._-' '_')
  herdr agent read "$pane" > "$EVIDENCE/log-$safe.txt" 2>&1 || true
done < "$EVIDENCE/panes.txt"
echo "  launched=$N done=$DONE elapsed=$(( $(date +%s) - START ))s"
clean_tabs
if ! node --experimental-strip-types "$TEST/verify.ts" > "$TEST/verify-out.json" 2>"$TEST/verify-err.txt"; then
  FAILED="11-full-power"
fi
python3 -c "import json; d=json.load(open('$TEST/verify-out.json')); print('  verify', 'PASS' if d['pass'] else 'FAIL', len([r for r in d['results'] if r['pass']]), '/', len(d['results']))" 2>/dev/null || cat "$TEST/verify-err.txt"
[ -n "$FAILED" ] && exit 1
exit 0

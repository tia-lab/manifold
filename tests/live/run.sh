#!/bin/bash
# Live matrix runner: 01-03 on real panes (one prompt each), 04-08 scripted semantics.
set -u
cd /media/Development/AI/manifold
WS=w9
MAIN=w9:t1
MODEL=deepseek/deepseek-flash
FAILED=""

clean_tabs() {
  for t in $(herdr tab list 2>&1 | python3 -c "import json,sys; print(' '.join(x['tab_id'] for x in json.load(sys.stdin)['result']['tabs'] if x['workspace_id']=='$WS' and x['tab_id']!='$MAIN'))"); do
    herdr tab close "$t" >/dev/null 2>&1
  done
  for i in $(seq 1 30); do
    [ "$(bash tests/live/fds.sh | wc -l)" = "0" ] && return 0
    sleep 0.5
  done
  echo "WARN panes still hold a root"
}

new_tab() {
  local out
  if [ "$#" -ge 3 ]; then
    out=$(herdr tab create --workspace $WS --label "$1" --no-focus --cwd "$2" --env "$3" 2>&1)
  else
    out=$(herdr tab create --workspace $WS --label "$1" --no-focus --cwd "$2" 2>&1)
  fi
  echo "$out" | python3 -c "import json,sys; print(json.load(sys.stdin)['result']['root_pane']['pane_id'])"
}

start_agent() {
  herdr agent start "$1" --kind pi --pane "$2" --timeout 120000 -- --model $MODEL --thinking low \
    --manifold-agent "$4" --manifold-root "$3" --session-dir "$3/.pi/manifold/sessions/$5" >/dev/null 2>&1
}

wait_ready() {
  for i in $(seq 1 80); do
    sleep 0.5
    r=$(herdr agent get "$1" 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin)['result']['agent']; print('1' if d.get('interactive_ready') else '')" 2>/dev/null)
    [ "$r" = "1" ] && return 0
  done
  return 1
}

ask() { herdr agent prompt "$1" "$2" >/dev/null 2>&1; }

wait_manifold() { # pane: the extension is loaded and activation has been attempted
  local n=0
  while [ "$n" -lt 120 ]; do
    sleep 0.5; n=$((n+1))
    herdr agent read "$1" 2>/dev/null | grep -q 'Manifold ·' && return 0
  done
  return 1
}

wait_text() {
  local n=0
  while [ "$n" -lt "$3" ]; do
    sleep 0.5; n=$((n+1))
    herdr agent read "$1" 2>/dev/null | grep -qE "$2" && return 0
  done
  return 1
}

run_verify() {
  if ! node --experimental-strip-types "$1" > /tmp/verify-out.json 2>/dev/null; then
    FAILED="$FAILED $(basename $(dirname $1))"
  fi
  python3 -c "import json;d=json.load(open('/tmp/verify-out.json'));print('  ',d['test'],'PASS' if d['pass'] else 'FAIL',len([r for r in d['results'] if r['pass']]),'/',len(d['results']))" 2>/dev/null || cat /tmp/verify-out.json
}

echo '== 01 broker-refusal'
clean_tabs
rm -rf /tmp/manifold-live/01-broker-refusal
node --experimental-strip-types tests/live/01-broker-refusal/prepare.ts >/dev/null
R1="$PWD/tests/live/01-broker-refusal/root"
P1=$(new_tab live-01 "$R1")
start_agent t01-lead "$P1" "$R1" lead lead
wait_ready "$P1" && wait_manifold "$P1" && ask "$P1" 'Call the manifold tool with exactly {"op":"status"} and print the exact result, then stop.'
wait_text "$P1" 'MANIFOLD_NATS_SERVERS' 60
herdr agent read "$P1" > "$R1/logs/lead.txt" 2>&1
clean_tabs
run_verify tests/live/01-broker-refusal/verify.ts

echo '== 02 activation-connect'
rm -rf /tmp/manifold-live/02-connected /tmp/manifold-live/02-unreachable
node --experimental-strip-types tests/live/02-activation-connect/prepare.ts >/dev/null
RC="$PWD/tests/live/02-activation-connect/root"
RU="$PWD/tests/live/02-activation-connect/root-unreachable"
PA=$(new_tab live-02a "$RC" MANIFOLD_NATS_SERVERS=nats://127.0.0.1:4222)
start_agent t02a-lead "$PA" "$RC" lead lead
wait_ready "$PA" && wait_manifold "$PA" && ask "$PA" 'Call the manifold tool with exactly {"op":"status"} and print the exact result, then stop.'
wait_text "$PA" '"transport":"connected"' 60
herdr agent read "$PA" > "$RC/logs/lead.txt" 2>&1
PB=$(new_tab live-02b "$RU" MANIFOLD_NATS_SERVERS=nats://127.0.0.1:1)
start_agent t02b-lead "$PB" "$RU" lead lead
wait_ready "$PB" && wait_manifold "$PB" && ask "$PB" 'Call the manifold tool with exactly {"op":"status"} and print the exact result, then stop.'
wait_text "$PB" 'TRANSPORT_DEGRADED' 60
herdr agent read "$PB" > "$RU/logs/lead.txt" 2>&1
PC=$(new_tab live-02dup "$RC" MANIFOLD_NATS_SERVERS=nats://127.0.0.1:4222)
start_agent t02d-lead "$PC" "$RC" lead lead-dup
wait_ready "$PC" && wait_manifold "$PC" && ask "$PC" 'Call the manifold tool with exactly {"op":"status"} and print the exact result, then stop.'
wait_text "$PC" 'CONFLICT|already bound|INACTIVE' 60
herdr agent read "$PC" > "$RC/logs/duplicate.txt" 2>&1
clean_tabs
run_verify tests/live/02-activation-connect/verify.ts

echo '== 03 first-message-wake (one operator prompt)'
rm -rf /tmp/manifold-live/03-first-message-wake
node --experimental-strip-types tests/live/03-first-message-wake/prepare.ts >/dev/null
R3="$PWD/tests/live/03-first-message-wake/root"
PL=$(new_tab live-03 "$R3" MANIFOLD_NATS_SERVERS=nats://127.0.0.1:4222)
start_agent t03-lead "$PL" "$R3" lead lead
wait_ready "$PL" && wait_manifold "$PL"
ask "$PL" "$(cat tests/live/03-first-message-wake/operator.txt)"
W=""
for i in $(seq 1 120); do
  sleep 1
  W=$(herdr agent list 2>&1 | python3 -c "import json,sys; a=[x['pane_id'] for x in json.load(sys.stdin)['result']['agents'] if x['workspace_id']=='$WS' and 'worker1' in str(x.get('name'))]; print(a[0] if a else '')")
  if [ -n "$W" ] && herdr agent read "$W" 2>/dev/null | grep -q '"accepted":true,"op":"ack"'; then break; fi
done
sleep 8
[ -n "$W" ] && herdr agent read "$W" > "$R3/logs/worker-teams.txt" 2>&1
clean_tabs
run_verify tests/live/03-first-message-wake/verify.ts

echo '== 04-08 semantics (scripted, real Stores)'
if ! node --experimental-strip-types tests/live/semantics.ts; then FAILED="$FAILED semantics"; fi

echo
echo '== summary'
for t in 01-broker-refusal 02-activation-connect 03-first-message-wake 04-assignment-liveness 05-whoami 06-archive-name 07-actionable-denials 08-crash-release-recovery; do
  python3 -c "import json;d=json.load(open('tests/live/$t/verified.json'));print('$t','PASS' if d['pass'] else 'FAIL',sum(1 for r in d['results'] if r['pass']),'/',len(d['results']))" 2>/dev/null || echo "$t MISSING"
done
echo
[ -z "$FAILED" ] && echo 'ALL PASS' || echo "FAILED:$FAILED"

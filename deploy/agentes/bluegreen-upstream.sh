#!/usr/bin/env bash
# Blue/green deploy of the pc-upstream Paperclip server on the agentes VM.
#   sudo ./bluegreen-upstream.sh <new-image> <expected-commit-sha>
# Green runs beside blue on 127.0.0.1:3103 with the heartbeat scheduler off,
# against the same database. Any failed check rolls back without asking.
set -euo pipefail

NEW_IMAGE="$1"
EXPECTED_SHA="$2"
STAMP="$(date -u +%Y%m%d-%H%M)"
ROLLBACK="paperclip:upstream-rollback-$STAMP"
COMPOSE=(docker compose -p pc-upstream -f /opt/paperclip-lab/compose/upstream.yml -f /opt/paperclip-lab/compose/agentes.override.yml)
GREEN=pc-upstream-green
GREEN_PORT=3103

log() { echo "[$(date -u +%H:%M:%S)] $*"; }

wait_health() { # port expected_sha timeout_s
  local port="$1" sha="$2" deadline=$(( $(date +%s) + $3 )) body
  while (( $(date +%s) < deadline )); do
    body="$(curl -fsS "http://127.0.0.1:$port/api/health" 2>/dev/null || true)"
    if [[ "$body" == *'"status":"ok"'* && "$body" == *"\"commit\":\"$sha\""* && "$body" == *'"bootstrapStatus":"ready"'* ]]; then
      log "health ok on $port: $body"; return 0
    fi
    sleep 5
  done
  log "health FAILED on $port; last body: ${body:-<none>}"; return 1
}

check_plugin() { # plugin ready, gate migration applied
  local q="select status from plugins where plugin_key='paperclipai.plugin-agent-evals';"
  local st; st="$(docker exec pc-upstream-db-1 psql -U paperclip -d paperclip -Atc "$q")"
  [[ "$st" == "ready" ]] || { log "plugin status: $st"; return 1; }
  local col; col="$(docker exec pc-upstream-db-1 psql -U paperclip -d paperclip -Atc \
    "select count(*) from information_schema.columns where table_schema='plugin_agent_evals_1a9341c5d7' and table_name='eval_runs' and column_name='verdict';")"
  [[ "$col" == "1" ]] || { log "migration 003 not applied"; return 1; }
  log "plugin ready, migration 003 applied"
}

rollback() {
  log "ROLLBACK to $ROLLBACK"
  docker rm -f "$GREEN" >/dev/null 2>&1 || true
  docker tag "$ROLLBACK" paperclip:upstream
  "${COMPOSE[@]}" up -d server
  local old_sha; old_sha="$(cat /tmp/bluegreen-old-sha)"
  if wait_health 3101 "$old_sha" 300; then log "rolled back, blue healthy"; else log "ROLLBACK UNHEALTHY - needs a human"; fi
  exit 1
}

old_body="$(curl -fsS http://127.0.0.1:3101/api/health)"
old_sha="$(sed -E 's/.*"commit":"([0-9a-f]+)".*/\1/' <<<"$old_body")"
echo "$old_sha" > /tmp/bluegreen-old-sha
log "blue runs $old_sha; tagging rollback $ROLLBACK"
docker tag paperclip:upstream "$ROLLBACK"

docker rm -f "$GREEN" >/dev/null 2>&1 || true
log "starting green $NEW_IMAGE on $GREEN_PORT"
docker run -d --name "$GREEN" --network pc-upstream_default \
  --env-file /etc/paperclip-lab/upstream.env \
  -e DATABASE_URL=postgres://paperclip:paperclip@db:5432/paperclip -e PORT=3100 -e SERVE_UI=true \
  -e PAPERCLIP_INSTANCE_ID=upstream -e PAPERCLIP_DEPLOYMENT_MODE=authenticated -e PAPERCLIP_DEPLOYMENT_EXPOSURE=public \
  -e HEARTBEAT_SCHEDULER_ENABLED=false \
  -v pc-upstream_paperclip-data:/paperclip --memory 6g --pids-limit 2048 \
  -p "127.0.0.1:$GREEN_PORT:3100" "$NEW_IMAGE" >/dev/null
if ! wait_health "$GREEN_PORT" "$EXPECTED_SHA" 600; then docker logs --tail 80 "$GREEN" || true; docker rm -f "$GREEN"; log "green failed; blue untouched"; exit 1; fi
check_plugin || { docker logs --tail 80 "$GREEN" || true; rollback; }
curl -fsS -o /dev/null "http://127.0.0.1:$GREEN_PORT/" || { log "green UI not served"; rollback; }

log "switching: retag and recreate blue"
docker rm -f "$GREEN" >/dev/null
docker tag "$NEW_IMAGE" paperclip:upstream
"${COMPOSE[@]}" up -d server
wait_health 3101 "$EXPECTED_SHA" 600 || { docker logs --tail 80 pc-upstream-server-1 || true; rollback; }
check_plugin || rollback
curl -fsS -o /dev/null "http://127.0.0.1:3101/" || rollback
log "DEPLOYED $EXPECTED_SHA (rollback image: $ROLLBACK)"

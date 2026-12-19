#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

project="timeline-smoke-$(openssl rand -hex 8)"
password=$(openssl rand -hex 16)

compose() {
  env -i PATH="$PATH" HOME="$HOME" TIMELINE_COMPOSE_PORT=0 TIMELINE_COMPOSE_PASSWORD="$password" \
    docker --context default compose -p "$project" -f compose.yaml --env-file /dev/null "$@"
}

cleanup() {
  if (( $? != 0 )); then
    compose logs >&2 || true
  fi
  compose down --volumes --rmi local
}
trap cleanup EXIT

request() {
  local path="$1"
  shift
  curl -q --noproxy '*' -sS --max-time 10 "$@" "$base$path"
}

start_timeline() {
  compose up --wait --wait-timeout 60 "$@"
  local address
  address="$(compose port timeline 3001)"
  [[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
  base="http://$address"
  request /api/health -f | jq -e '.status == "healthy" and .database == "connected"'
}

start_timeline --build
compose exec -T timeline sh -ec 'unzip -v >/dev/null && test -w "$TMPDIR"'
html="$(request / -f)"
[[ "$html" == *'<title>Timeline</title>'* ]]
entry="$(sed -n 's|.*<script [^>]*src="\(/assets/[^"]*\.js\)".*|\1|p' <<<"$html")"
[[ -n "$entry" ]]
request "$entry" -f -o /dev/null -w '%{content_type}\n' | grep -F 'javascript'
[[ "$(request /api/events -o /dev/null -w '%{http_code}')" == 401 ]]
event_id="$(request /api/events/manual -fu ":$password" \
  --json '{"timestamp":"2026-01-01T12:00:00Z","title":"Compose smoke test"}' | jq -e '.event.id | numbers')"
# Exercise app-state and the separate credential store without starting a sync.
request /api/sync/sources/jellyfin -fu ":$password" -X PATCH -o /dev/null \
  --json '{"enabled":false,"settings":{"url":"https://jellyfin.example.com"}}'
request /api/secrets/JELLYFIN_TOKEN -fu ":$password" -X PUT -o /dev/null \
  --json '{"origin":"https://jellyfin.example.com","value":"synthetic-token"}'

compose stop timeline
compose ps --all --format json timeline | jq -e '.State == "exited" and .ExitCode == 0'
start_timeline --force-recreate --no-build
request "/api/events/$event_id" -fu ":$password" | jq -e '.event.source == "manual" and .event.title == "Compose smoke test"'
request /api/sync/sources -fu ":$password" | jq -e '
  any(.sources[]; .name == "jellyfin" and .enabled == false and
    .settings.url == "https://jellyfin.example.com" and any(.secrets[]; .source == "store"))'

echo "OK: The web app and authentication worked. The event, settings and credential survived container replacement."

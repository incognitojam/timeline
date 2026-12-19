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

wait_for_import() {
  local job deadline=$((SECONDS + 30))
  while (( SECONDS < deadline )); do
    job="$(request "/api/jobs$1" -fu ":$password" | jq -c '.job // .jobs[0]')"
    case "$(jq -r '.status' <<<"$job")" in
      null|queued|running) sleep 0.25 ;;
      succeeded)
        jq -e --argjson count "$2" '.result | .errors == [] and .filesProcessed == $count and .eventsAdded == $count' <<<"$job"
        return ;;
      *) echo "Inbox job failed: $job" >&2; return 1 ;;
    esac
  done
  echo "Timed out waiting for inbox job $1" >&2
  return 1
}

spotify_zip() {
  # A fixed ZIP timestamp keeps both uploads byte-identical.
  python3 - <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.stdout.buffer, "w") as archive:
    entry = zipfile.ZipInfo("Spotify Extended Streaming History/Streaming_History_Audio_2026_0.json")
    archive.writestr(entry, '''[{
      "ts":"2026-01-01T12:34:56Z","platform":"Linux","ms_played":180000,
      "master_metadata_track_name":"Midnight Signal","master_metadata_album_artist_name":"The Comets",
      "spotify_track_uri":"spotify:track:example"
    }]''')
PY
}

import_spotify() {
  local id
  id="$(spotify_zip | request /api/inbox/upload -fu ":$password" -F source=music \
    -F 'file=@-;filename=history.zip;type=application/zip' | jq -e '.jobId | numbers')"
  wait_for_import "/$id" "$1"
  if (( $1 )); then
    request "/api/jobs/$id" -fu ":$password" | jq -e '.job.result.latestEvent | .date == "2026-01-01" and .id > 0'
  fi
}

check_track() {
  request '/api/day?date=2026-01-01&view=timeline' -fu ":$password" | jq -e '
    [.events[] | select(.source == "spotify")] | length == 1 and
      (.[0] | .source_account == "personal" and .type == "listen:track" and .title == "Midnight Signal" and .duration_ms == 180000)'
}

start_timeline --build
compose exec -T timeline sh -ec 'test -w "$TMPDIR"'
html="$(request / -f)"
[[ "$html" == *'<title>Timeline</title>'* ]]
entry="$(sed -n 's|.*<script [^>]*src="\(/assets/[^"]*\.js\)".*|\1|p' <<<"$html")"
[[ -n "$entry" ]]
request "$entry" -f -o /dev/null -w '%{content_type}\n' | grep -F 'javascript'
[[ "$(request /api/events -o /dev/null -w '%{http_code}')" == 401 ]]
request '/api/day?date=2026-01-02&view=timeline' -fu ":$password" | jq -e '.archiveEmpty == true'
request /api/inbox/sources -fu ":$password" -o /dev/null \
  --json '{"name":"music","type":"local","local":"music","parser":"spotify-history","account":"personal"}'
# Let the worker pick up the new source and finish scanning its empty folder.
wait_for_import '?kind=inbox-process&source=music' 0
request /api/stats -fu ":$password" | jq -e '.total_events == 0 and .sources == []'
import_spotify 1
request /api/stats -fu ":$password" | jq -e '.total_events == 1 and .sources[0].source == "spotify"'
check_track
request '/api/day?date=2026-01-02&view=timeline' -fu ":$password" | jq -e '.archiveEmpty == false'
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
check_track
import_spotify 0
check_track
request "/api/events/$event_id" -fu ":$password" | jq -e '.event.source == "manual" and .event.title == "Compose smoke test"'
request /api/sync/sources -fu ":$password" | jq -e '
  any(.sources[]; .name == "jellyfin" and .enabled == false and
    .settings.url == "https://jellyfin.example.com" and any(.secrets[]; .source == "store"))'

echo "OK: The web app and authentication worked. Events, settings and the credential survived container replacement. Uploading the Spotify ZIP again added no duplicates."

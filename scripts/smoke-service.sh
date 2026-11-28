#!/usr/bin/env bash
set -euo pipefail

# Smoke-test that the Timeline service boots and serves on this OS.
#
# Boots the source service (or TIMELINE_SERVICE_EXECUTABLE when supplied)
# against a throwaway database and a minimal
# config (scheduler enabled with zero sync sources, inbox watcher off) and a
# throwaway AUTH_PASSWORD so the production auth preflight passes. Importing
# the API module runs initDb() against the empty database, so this also
# exercises schema creation on the host's SQLite/Bun toolchain. Then waits for
# GET /api/health to report healthy and SIGTERMs the process, asserting a clean
# (exit 0) graceful shutdown.
#
# Linux CI runs the source smoke; artifact and app smoke drivers also use it
# to check the packaged runtime. Runs anywhere Bun + curl exist;
# `bun install` must have run before a source smoke.
#
# Usage: ./scripts/smoke-service.sh   (override the port with PORT=NNNN)
# TIMELINE_SMOKE_SEED_DIR: copy its timeline.db and app-state.db (with WAL files) in and boot
# against those copies instead of an empty database.
# TIMELINE_SMOKE_SAVE_DIR: after a clean shutdown, copy the databases to this
# new directory (it must not exist yet).

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE_CWD="${TIMELINE_SERVICE_CWD:-$ROOT}"
SERVICE_EXECUTABLE="${TIMELINE_SERVICE_EXECUTABLE:-}"
SEED_DIR="${TIMELINE_SMOKE_SEED_DIR:-}"
SAVE_DIR="${TIMELINE_SMOKE_SAVE_DIR:-}"

if [ -n "$SERVICE_EXECUTABLE" ] && [ ! -x "$SERVICE_EXECUTABLE" ]; then
  echo "FAIL: TIMELINE_SERVICE_EXECUTABLE is not executable: $SERVICE_EXECUTABLE" >&2
  exit 1
fi

PORT="${PORT:-3017}"
HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
BOOT_TIMEOUT_S="${BOOT_TIMEOUT_S:-30}"
STOP_TIMEOUT_S="${STOP_TIMEOUT_S:-15}"

TMP="$(mktemp -d)"
SVC_PID=""

cleanup() {
  if [ -n "${SVC_PID}" ] && kill -0 "${SVC_PID}" 2>/dev/null; then
    kill -KILL "${SVC_PID}" 2>/dev/null || true
  fi
  rm -rf "${TMP}" 2>/dev/null || true
}
trap cleanup EXIT

if [ -n "$SEED_DIR" ]; then
  # Nothing has them open, so each database and its WAL files copy consistently.
  cp "$SEED_DIR"/timeline.db* "$SEED_DIR"/app-state.db* "$TMP/"
fi

# Put the database path in config rather than the environment. This verifies
# the bootstrap resolves config before schema.ts captures the DB path.
cat > "${TMP}/config.toml" <<EOF
[database]
path = "${TMP}/timeline.db"

[scheduler]
enabled = true
stagger = false

[inbox]
watch_enabled = false
EOF

if [ -n "$SERVICE_EXECUTABLE" ]; then
  service_command=("$SERVICE_EXECUTABLE")
  bun_bin="$(dirname "$SERVICE_EXECUTABLE")/bun"
  service_path="$PATH"
else
  bun_bin="$(bun -e 'process.stdout.write(process.execPath)')"
  service_command=("$bun_bin" --no-env-file "$ROOT/src/service.ts")
  service_path="$(dirname "$bun_bin"):/usr/bin:/bin"
fi
# The service sees only these variables, so an exported TIMELINE_DB_PATH or the
# real HOME (and its ~/.config/timeline) can never point it at real data.
mkdir "$TMP/home"
service_env=(
  HOME="$TMP/home"
  PATH="$service_path"
  TIMELINE_CONFIG="$TMP/config.toml"
  TIMELINE_ENV_FILE="$TMP/missing.env"
  TIMELINE_MEDIA_PATH="$TMP/media"
  TIMELINE_INBOX_PATH="$TMP/inbox"
  TIMELINE_HOST=127.0.0.1
  TIMELINE_PORT="$PORT"
  AUTH_PASSWORD=smoke-test-password
  NODE_ENV=production
)
if [ -n "${TIMELINE_SERVICE_PAYLOAD:-}" ]; then
  service_env+=(TIMELINE_SERVICE_PAYLOAD="$TIMELINE_SERVICE_PAYLOAD")
fi

# Resolve the database path as the service will, and refuse one outside this run's directory.
# shellcheck disable=SC2016 # the TypeScript is for bun, not the shell
db_path="$(cd "$SERVICE_CWD" && env -i "${service_env[@]}" "$bun_bin" --no-env-file -e '
  const { loadConfig } = await import(process.argv[1]);
  process.stdout.write((await loadConfig()).database.path);
' "$ROOT/src/config/index.ts")"
case "$db_path" in
  "$TMP"/*) ;;
  *)
    echo "FAIL: the service would open '$db_path', outside $TMP" >&2
    exit 1
    ;;
esac

echo "Booting service (port ${PORT}, db ${db_path})..."
(
  cd "$SERVICE_CWD"
  exec env -i "${service_env[@]}" "${service_command[@]}"
) > "${TMP}/service.log" 2>&1 &
SVC_PID=$!

# Wait for the API to come up and report healthy.
healthy=0
deadline=$(( $(date +%s) + BOOT_TIMEOUT_S ))
while [ "$(date +%s)" -lt "${deadline}" ]; do
  if ! kill -0 "${SVC_PID}" 2>/dev/null; then
    echo "FAIL: service process exited during boot"
    cat "${TMP}/service.log"
    exit 1
  fi
  body="$(curl -fsS "${HEALTH_URL}" 2>/dev/null || true)"
  if [ -n "${body}" ] && printf '%s' "${body}" | tr -d ' \n' | grep -q '"status":"healthy"'; then
    healthy=1
    echo "Healthy: ${body}"
    break
  fi
  sleep 0.5
done

if [ "${healthy}" -ne 1 ]; then
  echo "FAIL: /api/health did not report healthy within ${BOOT_TIMEOUT_S}s"
  cat "${TMP}/service.log"
  exit 1
fi

if [ -n "${TIMELINE_SMOKE_EXPECT_COMMIT:-}" ] &&
  ! printf '%s' "$body" | grep -q "\"commit\":\"${TIMELINE_SMOKE_EXPECT_COMMIT}\""; then
  echo "FAIL: /api/health did not report commit ${TIMELINE_SMOKE_EXPECT_COMMIT}"
  echo "$body"
  exit 1
fi

if [ -n "${TIMELINE_SMOKE_EXPECT_BUILD:-}" ] &&
  ! printf '%s' "$body" | grep -q "\"build\":\"${TIMELINE_SMOKE_EXPECT_BUILD}\""; then
  echo "FAIL: /api/health did not report build ${TIMELINE_SMOKE_EXPECT_BUILD}"
  echo "$body"
  exit 1
fi

if [ "${TIMELINE_SMOKE_EXPECT_WEB:-0}" = "1" ]; then
  web_headers="${TMP}/web-headers"
  web_body="$(curl -fsS -D "$web_headers" "http://127.0.0.1:${PORT}/")"
  if ! printf '%s' "$web_body" | grep -qi '<!doctype html>'; then
    echo "FAIL: packaged web frontend was not served"
    exit 1
  fi
  # The policy is defined once, in src/api/index.ts; check its script rule reached the page.
  if ! grep -qi "^content-security-policy:.*script-src 'self'" "$web_headers"; then
    echo "FAIL: packaged web frontend was served without its Content-Security-Policy"
    cat "$web_headers"
    exit 1
  fi
fi

# Assert a clean graceful shutdown on SIGTERM (service.ts calls process.exit(0)).
echo "Sending SIGTERM..."
kill -TERM "${SVC_PID}"
( sleep "${STOP_TIMEOUT_S}" && kill -KILL "${SVC_PID}" 2>/dev/null ) &
watchdog=$!
if wait "${SVC_PID}"; then
  code=0
else
  code=$?
fi
kill "${watchdog}" 2>/dev/null || true
wait "${watchdog}" 2>/dev/null || true
SVC_PID=""

if [ "${code}" -ne 0 ]; then
  echo "FAIL: service did not exit cleanly on SIGTERM (exit ${code})"
  cat "${TMP}/service.log"
  exit 1
fi

if [ -n "$SAVE_DIR" ]; then
  mkdir "$SAVE_DIR"
  cp "$TMP"/timeline.db* "$TMP"/app-state.db* "$SAVE_DIR/"
fi

echo "OK: service booted, served /api/health, and shut down cleanly."

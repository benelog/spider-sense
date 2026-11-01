#!/usr/bin/env bash
# Retakes every picture under manual/modules/ROOT/images from the shared demo: MINUTES (6) of
# traffic, the pages, then the Services page from a standalone once the applications have stopped.
#
#   scripts/screenshots.sh            build first, then run
#   scripts/screenshots.sh --no-build run what is already built
#
# The demo writes to a file of its own under build/screenshots, so ~/db/spider-sense does not
# grow and the pictures hold this run alone. It needs the ports of scripts/demo-shared.sh and
# Playwright (scripts/screenshots.mjs says how to get it).
set -euo pipefail
cd "$(dirname "$0")/.."

NO_BUILD=()
if [[ "${1:-}" == "--no-build" ]]; then NO_BUILD=(--no-build); fi

MINUTES="${MINUTES:-6}"
SENSE_PORT="${SENSE_PORT:-4000}"
export SENSE_PORT
URL="http://127.0.0.1:$SENSE_PORT"
DATA="build/screenshots"
LOGS="build/demo-logs"
mkdir -p "$DATA" "$LOGS"
rm -f "$DATA"/sense.*
export SPIDERSENSE_DB="$PWD/$DATA/sense"

wait_for() {   # wait_for <url> <what>
    for _ in $(seq 1 300); do
        if curl -sf -o /dev/null "$1"; then return 0; fi
        sleep 1
    done
    echo "$2 did not come up at $1; see $LOGS" >&2
    return 1
}

scripts/demo-shared.sh "${NO_BUILD[@]}" &
DEMO_PID=$!
SENSE_PID=""
stop() {
    if kill -0 "$DEMO_PID" 2>/dev/null; then
        kill "$DEMO_PID" 2>/dev/null || true
        wait "$DEMO_PID" 2>/dev/null || true
    fi
    if [[ -n "$SENSE_PID" ]] && kill -0 "$SENSE_PID" 2>/dev/null; then
        kill "$SENSE_PID" 2>/dev/null || true
        wait "$SENSE_PID" 2>/dev/null || true
    fi
}
trap stop EXIT INT TERM

wait_for "$URL/api/status" "Spider Sense"
wait_for http://127.0.0.1:8081/api/health silk-bookstore
wait_for http://127.0.0.1:8082/api/health spring-orders
wait_for http://127.0.0.1:8083/api/health servlet-warehouse

echo "screenshots: $MINUTES min of traffic"
sleep $((MINUTES * 60))
node scripts/screenshots.mjs --url="$URL" --skip=services-standalone

kill "$DEMO_PID" 2>/dev/null || true
wait "$DEMO_PID" 2>/dev/null || true

SENSE_JAR="$(ls spider-sense-agent/build/libs/spider-sense-[0-9]*.jar | head -1)"
java -jar "$SENSE_JAR" --port="$SENSE_PORT" --db="$SPIDERSENSE_DB" >"$LOGS/screenshots-standalone.log" 2>&1 &
SENSE_PID=$!
wait_for "$URL/api/status" "Spider Sense"
node scripts/screenshots.mjs --url="$URL" --only=services-standalone

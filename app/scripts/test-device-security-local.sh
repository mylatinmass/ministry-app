#!/bin/sh
set -eu
export MINISTRY_TEST_SOCKET=$(mktemp -d /private/tmp/ministry-test-XXXXXXXX)
initdb -D "$MINISTRY_TEST_SOCKET/data" -U ministry_test --auth-local=trust --auth-host=reject --no-locale -E UTF8 >/dev/null
pg_ctl -D "$MINISTRY_TEST_SOCKET/data" -o "-k $MINISTRY_TEST_SOCKET -p 55488 -c listen_addresses=''" -l "$MINISTRY_TEST_SOCKET/pg.log" -w start
cleanup() {
  pg_ctl -D "$MINISTRY_TEST_SOCKET/data" -m fast -w stop &&
    node -e 'const dir = process.env.MINISTRY_TEST_SOCKET; if (/^\/private\/tmp\/ministry-test-[a-zA-Z0-9]+$/.test(dir)) require("node:fs").rmSync(dir, {recursive: true})'
}
trap cleanup EXIT
node --test scripts/test-device-security.mjs scripts/test-roster.mjs scripts/test-attendance-defaults.mjs scripts/test-template-scope.mjs

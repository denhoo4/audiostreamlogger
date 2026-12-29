#!/usr/bin/env bash
# End-to-end check of the frontend login wall against a RUNNING stack started
# with the e2e override (mock IdP + AUTH_ALLOW_DISCOVERY_OVERRIDE=1):
#
#   docker compose -f docker-compose.yml -f docker-compose.e2e.yml up -d --build --wait
#   bash scripts/e2e-auth.sh
#
# Environment:
#   BASE            stack URL (default http://localhost:9703)
#   COMPOSE         compose command incl. -f files (default: the two files above)
#   ADMIN_USER      admin username (default: the documented seed "admin")
#   ADMIN_PASSWORD  admin password (default: the one of docker-compose.e2e.yml); never printed
#
# Every state-changing call sends `Origin: $BASE` because the api's origin guard
# answers 403 without Origin/Referer. Host curl calls reach the mock IdP through
# `--resolve mock-idp:9810:127.0.0.1` (the api reaches it by service name).
# The `xfh` step sends `Host: internal` with `curl -H 'Host: internal'` against
# http://localhost:9703 to imitate a TLS proxy that does not preserve Host.
#
# The script creates throwaway users and a throwaway audio folder
# (e2e_auth_test) and removes them again; it refuses to run when a Google or
# Microsoft provider is already configured, so real settings are never touched.
# It ends with the master switch OFF.
set -euo pipefail

BASE="${BASE:-http://localhost:9703}"
COMPOSE="${COMPOSE:-docker compose -f docker-compose.yml -f docker-compose.e2e.yml}"
ADMIN_USER="${ADMIN_USER:-admin}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-test-admin-password}"
FOLDER="e2e_auth_test"
PAST="${FOLDER}-2026-01-01-00"
LIVE_HOUR="2026-01-01-01"
GROW_HOUR="2026-01-01-02"
MOCK="http://mock-idp:9810"
RESOLVE=(--resolve mock-idp:9810:127.0.0.1)
LOCAL_EMAIL="e2e-local@example.test"
GOOGLE_EMAIL="e2e-google@example.test"
LOCAL_PASSWORD="e2e-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
MOCK_SECRET="mock-client-secret"

TMP="$(mktemp -d)"
ADMIN_JAR="$TMP/admin.jar"
USER_JAR="$TMP/user.jar"
GUSER_JAR="$TMP/guser.jar"
PASSES=0

pass() { PASSES=$((PASSES + 1)); echo "PASS: $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
json_get() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
expect() { # expect <wanted> <label> <curl args...>
    local want="$1" label="$2"; shift 2
    local got; got="$(status "$@")"
    [ "$got" = "$want" ] || fail "$label: expected $want, got $got"
    pass "$label ($got)"
}
api_exec() { $COMPOSE exec -T api sh -c "$1"; }
admin_put() { # admin_put <json>
    curl -s -b "$ADMIN_JAR" -H "Origin: $BASE" -H 'Content-Type: application/json' \
        -X PUT -d "$1" -o "$TMP/put.json" -w '%{http_code}' "$BASE/api/admin/auth/settings"
}
wait_api() {
    for _ in $(seq 1 90); do
        [ "$(status "$BASE/auth/app/config")" = "200" ] && return 0
        sleep 1
    done
    fail "api did not come back"
}
user_id() { # user_id <email>
    curl -s -b "$ADMIN_JAR" "$BASE/api/admin/auth/users" |
        json_get "next((u['id'] for u in d if u['email']=='$1'), '')"
}

cleanup() {
    set +e
    if [ -s "$ADMIN_JAR" ]; then
        admin_put '{"requireLogin":false}' >/dev/null
        admin_put '{"google":{"enabled":false,"clearClientSecret":true,"clientId":"","discoveryOverride":null}}' >/dev/null
        for e in "$LOCAL_EMAIL" "$GOOGLE_EMAIL"; do
            id="$(user_id "$e")"
            [ -n "$id" ] && curl -s -o /dev/null -b "$ADMIN_JAR" -H "Origin: $BASE" -X DELETE "$BASE/api/admin/auth/users/$id"
        done
        if [ -n "${INITIAL_BASE_URL+x}" ]; then
            admin_put "{\"publicBaseUrl\":${INITIAL_BASE_URL_JSON}}" >/dev/null
        fi
    fi
    api_exec "rm -rf /usr/src/app/audio/$FOLDER" >/dev/null 2>&1
    rm -rf "$TMP"
}
trap cleanup EXIT

echo "== preflight"
expect 200 "public app-config reachable" "$BASE/api/app-config/public"
expect 200 "mock IdP reachable from the host" "${RESOLVE[@]}" "$MOCK/jwks"
$COMPOSE exec -T frontend nginx -t >/dev/null 2>&1 || fail "nginx -t in the frontend container"
pass "nginx -t"

echo "== admin login"
code="$(curl -s -c "$ADMIN_JAR" -H "Origin: $BASE" -H 'Content-Type: application/json' \
    -d "{\"username\":\"$ADMIN_USER\",\"password\":\"$ADMIN_PASSWORD\"}" -o /dev/null -w '%{http_code}' "$BASE/auth/login")"
[ "$code" = "200" ] || fail "admin login ($code); set ADMIN_USER/ADMIN_PASSWORD"
pass "admin login"
curl -s -b "$ADMIN_JAR" "$BASE/api/admin/auth/settings" > "$TMP/initial.json"
python3 - "$TMP/initial.json" <<'PY' || fail "a real provider is configured; refusing to touch it"
import json, sys
d = json.load(open(sys.argv[1]))
assert d["discoveryOverrideAllowed"], "start the stack with docker-compose.e2e.yml"
for p in ("google", "microsoft"):
    assert not d[p]["enabled"] and not d[p]["secretConfigured"], p
PY
INITIAL_BASE_URL="$(json_get "d['publicBaseUrl']" < "$TMP/initial.json")"
INITIAL_BASE_URL_JSON="$(json_get "json.dumps(d['publicBaseUrl'] or None)" < "$TMP/initial.json")"
pass "no real provider configured; override allowed"

echo "== test audio"
api_exec "set -e; d=/usr/src/app/audio/$FOLDER; mkdir -p \$d/.live; \
  head -c 65536 /dev/urandom > \$d/$PAST.mp3; echo '{\"data\":[[0,1,0]]}' > \$d/$PAST.json; \
  head -c 4096 /dev/urandom > \$d/.live/$LIVE_HOUR.mp3; head -c 8192 /dev/urandom > \$d/.live/$GROW_HOUR.mp3"
AUDIO="$BASE/audio/$FOLDER/$PAST.mp3"
PEAKS="$BASE/audio/$FOLDER/$PAST.json"
LIVE="$BASE/audio/$FOLDER/.live/$LIVE_HOUR.mp3"
GROW="$BASE/audio/$FOLDER/.live/$GROW_HOUR.mp3"
pass "test files created"

echo "== xfh: Origin check behind a TLS proxy that does not preserve Host"
[ "$(admin_put '{"publicBaseUrl":null}')" = "200" ] || fail "unset base URL"
# curl matches jar cookies against the Host header, so pass the admin cookie explicitly.
ADMIN_COOKIE="connect.sid=$(awk '$6 == "connect.sid" { print $7 }' "$ADMIN_JAR")"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $ADMIN_COOKIE" -X PUT -H 'Content-Type: application/json' \
    -H 'Host: internal' -H 'X-Forwarded-Host: logger.example' -H 'X-Forwarded-Proto: https' \
    -H 'Origin: https://logger.example' -d '{"sessionDays":30}' "$BASE/api/admin/auth/settings")"
[ "$code" = "200" ] || fail "xfh: forwarded host accepted (got $code)"
pass "xfh: X-Forwarded-Host preserved by nginx, Origin accepted (200)"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: $ADMIN_COOKIE" -X PUT -H 'Content-Type: application/json' \
    -H 'Host: internal' -H 'X-Forwarded-Host: logger.example' -H 'X-Forwarded-Proto: https' \
    -H 'Origin: https://evil.example' -d '{"sessionDays":30}' "$BASE/api/admin/auth/settings")"
[ "$code" = "403" ] || fail "xfh: foreign origin rejected (got $code)"
pass "xfh: foreign Origin rejected (403)"

echo "== configure: base URL, mock Google, users, switch ON"
[ "$(admin_put "{\"publicBaseUrl\":\"$BASE\"}")" = "200" ] || fail "set base URL"
[ "$(admin_put "{\"google\":{\"enabled\":true,\"clientId\":\"e2e-google-client\",\"clientSecret\":\"$MOCK_SECRET\",\"discoveryOverride\":\"$MOCK/google/.well-known/openid-configuration\"}}")" = "200" ] \
    || fail "configure mock google: $(cat "$TMP/put.json")"
grep -q "$MOCK_SECRET" "$TMP/put.json" && fail "secret echoed by PUT"
pass "settings saved (secret not echoed)"
for body in "{\"email\":\"$LOCAL_EMAIL\",\"password\":\"$LOCAL_PASSWORD\"}" "{\"email\":\"$GOOGLE_EMAIL\"}"; do
    code="$(curl -s -o /dev/null -w '%{http_code}' -b "$ADMIN_JAR" -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$body" "$BASE/api/admin/auth/users")"
    [ "$code" = "201" ] || fail "create user ($code)"
done
pass "test users created"
[ "$(admin_put '{"requireLogin":true}')" = "200" ] || fail "switch on"
pass "master switch ON"

echo "== without a cookie everything behind the wall is 401"
expect 401 "audio" "$AUDIO"
expect 401 "audio with Range" -H 'Range: bytes=0-1023' "$AUDIO"
expect 401 "peaks json" "$PEAKS"
expect 401 ".live file" "$LIVE"
expect 401 "/api/settings" "$BASE/api/settings"
expect 401 "/api/settings2" "$BASE/api/settings2"
expect 401 "/util/selection-export" -X POST -H 'Content-Type: application/json' -d '{}' "$BASE/util/selection-export"
expect 401 "admin cookie does not open the player" -b "$ADMIN_JAR" "$AUDIO"
expect 200 "public config stays public" "$BASE/api/app-config/public"
expect 200 "admin API unaffected" -b "$ADMIN_JAR" "$BASE/api/streams"
expect 404 "/internal/auth/check not reachable" "$BASE/internal/auth/check"
expect 404 "/_auth_check not reachable" "$BASE/_auth_check"

echo "== local login"
code="$(curl -s -c "$USER_JAR" -H "Origin: $BASE" -H 'Content-Type: application/json' \
    -d "{\"email\":\"$LOCAL_EMAIL\",\"password\":\"$LOCAL_PASSWORD\"}" -o /dev/null -w '%{http_code}' "$BASE/auth/app/login")"
[ "$code" = "200" ] || fail "local login ($code)"
pass "local login"
expect 200 "/api/settings with cookie" -b "$USER_JAR" "$BASE/api/settings"
expect 200 "/api/settings2 with cookie" -b "$USER_JAR" "$BASE/api/settings2"
expect 200 "audio with cookie" -b "$USER_JAR" "$AUDIO"
expect 200 "peaks with cookie" -b "$USER_JAR" "$PEAKS"
expect 200 ".live with cookie" -b "$USER_JAR" "$LIVE"
hdr="$(curl -s -o /dev/null -D - -b "$USER_JAR" -H 'Range: bytes=0-1023' "$AUDIO" | tr -d '\r')"
echo "$hdr" | grep -q '^HTTP/1.1 206' || fail "Range 0-1023 not 206"
echo "$hdr" | grep -qi '^content-range: bytes 0-1023/65536$' || fail "Content-Range 0-1023"
echo "$hdr" | grep -qi '^cache-control: private' || fail "Cache-Control private on audio"
pass "Range bytes=0-1023 -> 206, Content-Range bytes 0-1023/65536, Cache-Control private"
hdr="$(curl -s -o /dev/null -D - -b "$USER_JAR" -H 'Range: bytes=1000-' "$AUDIO" | tr -d '\r')"
echo "$hdr" | grep -qi '^content-range: bytes 1000-65535/65536$' || fail "Content-Range 1000-"
pass "Range bytes=1000- -> 206, Content-Range bytes 1000-65535/65536"

echo "== growing current-hour file"
api_exec "for i in 1 2 3 4 5 6; do head -c 4096 /dev/urandom >> /usr/src/app/audio/$FOLDER/.live/$GROW_HOUR.mp3; sleep 0.3; done" &
WRITER=$!
sizes=()
for _ in 1 2 3; do
    total="$(curl -s -o /dev/null -D - -b "$USER_JAR" -H 'Range: bytes=0-1023' "$GROW" | tr -d '\r' | sed -n 's/^[Cc]ontent-[Rr]ange: bytes 0-1023\///p')"
    [ -n "$total" ] || fail "growing file: no 206 Content-Range"
    sizes+=("$total")
    sleep 0.7
done
wait "$WRITER"
[ "${sizes[2]}" -gt "${sizes[0]}" ] || fail "growing file size did not increase (${sizes[*]})"
pass "growing file streams with 206 and an increasing total (${sizes[*]})"

echo "== mock IdP (Google) login"
oidc_login() { # oidc_login <jar> <claims-json> -> prints final Location
    local jar="$1" claims="$2" loc
    curl -s "${RESOLVE[@]}" -o /dev/null -H 'Content-Type: application/json' -d "{\"claims\":$claims}" "$MOCK/__claims"
    loc="$(curl -s -c "$jar" -b "$jar" -o /dev/null -w '%{redirect_url}' "$BASE/auth/app/oidc/google/start?next=%2F%3Fe2e%3D1")"
    case "$loc" in "$MOCK"/*) ;; *) fail "start did not redirect to the mock ($loc)";; esac
    loc="$(curl -s "${RESOLVE[@]}" -o /dev/null -w '%{redirect_url}' "$loc")"
    case "$loc" in "$BASE/auth/app/oidc/google/callback"*) ;; *) fail "mock did not redirect back ($loc)";; esac
    curl -s -c "$jar" -b "$jar" -o /dev/null -w '%{redirect_url}' "$loc"
}
loc="$(oidc_login "$GUSER_JAR" "{\"email\":\"$GOOGLE_EMAIL\",\"sub\":\"e2e-sub-1\"}")"
[ "$loc" = "$BASE/?e2e=1" ] || fail "google callback redirect ($loc)"
pass "mock Google login redirects to next"
expect 206 "audio Range with the Google session" -b "$GUSER_JAR" -H 'Range: bytes=0-1023' "$AUDIO"
loc="$(oidc_login "$TMP/unverified.jar" "{\"email\":\"$GOOGLE_EMAIL\",\"sub\":\"e2e-sub-1x\",\"email_verified\":false}")"
[ "$loc" = "$BASE/login?status=not_allowed" ] || fail "unverified email ($loc)"
pass "unverified Google email -> /login?status=not_allowed"
loc="$(oidc_login "$TMP/pending.jar" '{"email":"e2e-stranger@example.test","sub":"e2e-sub-2"}')"
[ "$loc" = "$BASE/login?status=pending" ] || fail "unknown email ($loc)"
pass "unknown Google email -> /login?status=pending"
id="$(user_id e2e-stranger@example.test)"; [ -n "$id" ] && curl -s -o /dev/null -b "$ADMIN_JAR" -H "Origin: $BASE" -X DELETE "$BASE/api/admin/auth/users/$id"

echo "== backup download is scrubbed"
curl -s -b "$ADMIN_JAR" -o "$TMP/backup.db" "$BASE/api/backup/db"
head -c 15 "$TMP/backup.db" | grep -q 'SQLite format 3' || fail "backup is not a SQLite file"
for s in "$MOCK_SECRET" "$LOCAL_PASSWORD"; do
    n="$(grep -a -c -- "$s" "$TMP/backup.db" || true)"
    [ "$n" = "0" ] || fail "backup contains a secret"
done
pass "backup db byte-grep: 0 secrets"

echo "== block takes effect on the next request"
id="$(user_id "$LOCAL_EMAIL")"
code="$(curl -s -o /dev/null -w '%{http_code}' -b "$ADMIN_JAR" -H "Origin: $BASE" -X POST "$BASE/api/admin/auth/users/$id/block")"
[ "$code" = "200" ] || fail "block ($code)"
expect 401 "blocked user: audio" -b "$USER_JAR" "$AUDIO"
expect 401 "blocked user: /api/settings" -b "$USER_JAR" "$BASE/api/settings"

echo "== api down: audio fails closed (500), with the switch ON and OFF"
$COMPOSE stop api >/dev/null 2>&1
expect 500 "api down, switch ON" -b "$GUSER_JAR" "$AUDIO"
$COMPOSE start api >/dev/null 2>&1; wait_api
[ "$(admin_put '{"requireLogin":false}')" = "200" ] || fail "switch off"
$COMPOSE stop api >/dev/null 2>&1
expect 500 "api down, switch OFF" "$AUDIO"
$COMPOSE start api >/dev/null 2>&1; wait_api
[ "$(admin_put '{"requireLogin":true}')" = "200" ] || fail "switch on"

echo "== api recreate: nginx re-resolves without a frontend restart"
before="$(docker inspect -f '{{.State.StartedAt}}' "$($COMPOSE ps -q frontend)")"
$COMPOSE up -d --no-deps --force-recreate api >/dev/null 2>&1; wait_api
for _ in $(seq 1 15); do [ "$(status -b "$GUSER_JAR" "$AUDIO")" = "200" ] && break; sleep 1; done
expect 206 "audio after api recreate" -b "$GUSER_JAR" -H 'Range: bytes=0-1023' "$AUDIO"
after="$(docker inspect -f '{{.State.StartedAt}}' "$($COMPOSE ps -q frontend)")"
[ "$before" = "$after" ] || fail "frontend was restarted"
pass "frontend not restarted"

echo "== switch OFF: open again"
[ "$(admin_put '{"requireLogin":false}')" = "200" ] || fail "switch off"
expect 200 "audio without cookie, switch OFF" "$AUDIO"
expect 200 "/api/settings without cookie, switch OFF" "$BASE/api/settings"

echo "ALL PASSED ($PASSES checks)"

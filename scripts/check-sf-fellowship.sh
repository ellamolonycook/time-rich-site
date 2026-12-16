#!/usr/bin/env bash
# Post-deploy check for POST /sf-fellowship, run against the LIVE Worker.
#
# Run it after `cd worker && npx wrangler deploy`, not before: everything here
# reads what is actually deployed, so a PASS means the live Worker is right,
# and nothing in this branch can make it pass on its own.
#
#   scripts/check-sf-fellowship.sh
#   scripts/check-sf-fellowship.sh https://time-rich-forms.timerich.workers.dev
#
# Checks:
#   1. The CORS preflight answers for the new site's origin, and the live
#      Stanley site's origin still answers on /stanley.
#   2. A submission with the honeypot filled is accepted and saves nothing.
#
# Exits 0 only if every check passed.

set -uo pipefail

WORKER="${1:-https://time-rich-forms.timerich.workers.dev}"
SF_ORIGIN="https://superhumanfounders.com"
SH_ORIGIN="https://superhumanaccelerator.com"

passed=0
failed=0

pass () { passed=$((passed + 1)); printf 'PASS  %s\n' "$1"; }
fail () { failed=$((failed + 1)); printf 'FAIL  %s\n' "$1"; [ $# -gt 1 ] && printf '        %s\n' "$2"; }

printf '\nChecking %s\n\n' "$WORKER"

# ---------------------------------------------------------------------------
# 1. The preflight. A browser on the new site cannot POST at all unless this
#    answers 2xx AND echoes that exact origin back.
# ---------------------------------------------------------------------------
preflight () {
  local origin="$1" route="$2"
  local head status allow

  head=$(curl -s -i -X OPTIONS "$WORKER$route" \
    -H "Origin: $origin" \
    -H 'Access-Control-Request-Method: POST' \
    -H 'Access-Control-Request-Headers: content-type' \
    --max-time 20 2>/dev/null)

  if [ -z "$head" ]; then
    fail "OPTIONS $route from $origin" "no response from the worker"
    return
  fi

  status=$(printf '%s' "$head" | head -1 | awk '{print $2}')
  # Header names are case-insensitive, and the value can carry a trailing \r.
  allow=$(printf '%s' "$head" \
    | tr -d '\r' \
    | grep -i '^access-control-allow-origin:' \
    | head -1 \
    | sed 's/^[^:]*: *//')

  if [ "$status" != "204" ] && [ "$status" != "200" ]; then
    fail "OPTIONS $route from $origin returns 204/200" "got $status"
  elif [ "$allow" != "$origin" ]; then
    fail "OPTIONS $route from $origin echoes that origin" "got '${allow:-none}'"
  else
    pass "OPTIONS $route from $origin -> $status, allow-origin $allow"
  fi
}

preflight "$SF_ORIGIN" "/sf-fellowship"
preflight "$SH_ORIGIN" "/stanley"

# ---------------------------------------------------------------------------
# 2. The honeypot. A bot that fills the hidden field is told everything is
#    fine and nothing is written: no Notion row, no Slack post, no email.
#    A 200 with {"ok":true} is what that silence looks like from outside.
#
#    The name is stamped so that if this ever DOES write a row, the row is
#    obvious in Notion and easy to delete.
# ---------------------------------------------------------------------------
STAMP="honeypot check $(date -u +%Y-%m-%dT%H:%M:%SZ)"

body=$(curl -s -X POST "$WORKER/sf-fellowship" \
  -H 'Content-Type: application/json' \
  -H "Origin: $SF_ORIGIN" \
  --max-time 20 \
  -d "{\"full_name\":\"$STAMP\",\"email\":\"honeypot@example.com\",\"why\":\"Filled honeypot, should never be saved.\",\"_gotcha\":\"bot\"}" 2>/dev/null)

if [ -z "$body" ]; then
  fail "POST /sf-fellowship with a filled honeypot" "no response from the worker"
elif printf '%s' "$body" | grep -q '"ok":true'; then
  pass "POST /sf-fellowship with a filled honeypot -> $body"
  printf '      Nothing should have been saved. If a row named\n'
  printf "      \"%s\" appears in Grant Applications, the honeypot is broken.\n" "$STAMP"
else
  fail "POST /sf-fellowship with a filled honeypot is accepted" "got $body"
fi

# A real-looking submission is NOT sent from here: it would file a row and
# email the archive address. The suite in scripts/tests covers that path.

printf '\n%s passed, %s failed\n\n' "$passed" "$failed"
[ "$failed" -eq 0 ] || exit 1

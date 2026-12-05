#!/usr/bin/env bash
# Creates a single-use worker enrollment token for an existing account.
# Reads EMAIL and PASSWORD from the environment (prompts if unset); the
# password is never echoed or written to disk.
source "$(dirname "$0")/lib.sh"
URL="${COORDINATOR_URL:-http://localhost:8080}"
EMAIL="${EMAIL:-}"; PASSWORD="${PASSWORD:-}"
[ -n "$EMAIL" ] || read -r -p "Account email: " EMAIL
[ -n "$PASSWORD" ] || { read -r -s -p "Password: " PASSWORD; echo; }
body="$(python3 -c 'import json,sys; print(json.dumps({"email":sys.argv[1],"password":sys.argv[2]}))' "$EMAIL" "$PASSWORD")"
tok="$(curl -fsS -X POST "$URL/v1/auth/login" -H 'Content-Type: application/json' --data-binary @- <<<"$body" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')" || die "login failed"
mint() { curl -sS -X POST "$URL/v1/workers/enrollment-tokens" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' -d "{\"label\":\"$(hostname)\"}"; }
resp="$(mint)"
if echo "$resp" | grep -q contribution_consent_required; then
  cat >&2 <<'TXT'
Contributing compute means your machine processes other people's requests and
can read their prompts and answers. You agree not to log or retain them, and
you bear the electricity and hardware cost; completed work earns credits.
TXT
  read -r -p "Record your consent to contribute compute? [y/N] " a 
  [ "$a" = y ] || die "consent not given; no token created"
  pv="$(curl -fsS "$URL/v1/consents" -H "Authorization: Bearer $tok" | python3 -c 'import json,sys; print(json.load(sys.stdin)["current_policy_version"])')"
  curl -fsS -o /dev/null -X POST "$URL/v1/consents" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' \
    -d "{\"consent_type\":\"compute_contribution\",\"granted\":true,\"policy_version\":\"$pv\",\"source\":\"cli\"}"
  resp="$(mint)"
fi
echo "$resp" | python3 -c 'import json,sys; d=json.load(sys.stdin)
if "token" not in d: sys.exit("error: "+d.get("error",{}).get("message","could not create token"))
print("export COLLECTIVE_ENROLLMENT_TOKEN="+d["token"]); print("# expires "+d["expires_at"], file=sys.stderr)'

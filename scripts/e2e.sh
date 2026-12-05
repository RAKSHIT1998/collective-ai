#!/usr/bin/env bash
# End-to-end check against a RUNNING coordinator and at least one worker:
#  1. the mobile app's networking code (Node) registers, verifies a signed
#     manifest, submits a shared job, drops the stream mid-answer, resumes,
#     and checks the result matches the server;
#  2. the OpenAI-compatible endpoint answers with a fresh API key, streaming.
# Uses throwaway accounts on the target coordinator. Never point it at
# production.
source "$(dirname "$0")/lib.sh"
URL="${COORDINATOR_URL:-http://localhost:8080}"
MODEL="${LIVE_MODEL:-qwen2.5-0.5b-instruct-q4_k_m}"

curl -fsS -m 3 "$URL/healthz" >/dev/null || die "coordinator not reachable at $URL (make dev)"
online="$(curl -fsS "$URL/v1/network/status" | python3 -c 'import json,sys; print(json.load(sys.stdin)["online_workers"])')"
[ "$online" -gt 0 ] || die "no worker online (make worker-run)"
ok "coordinator up at $URL with $online worker(s) online"

echo "== mobile client (shared job, disconnect + resume)"
(cd apps/mobile && LIVE_COORDINATOR_URL="$URL" LIVE_MODEL="$MODEL" npx jest __tests__/live.test.ts --silent=false 2>&1 | grep -E '"status"|Tests:|✕|●' )

echo "== OpenAI-compatible API"
email="e2e-$(date +%s)-$RANDOM@example.test"
tok="$(curl -fsS -X POST "$URL/v1/auth/register" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$email\",\"password\":\"e2e-password-$RANDOM$RANDOM\",\"display_name\":\"e2e\"}" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')"
key="$(curl -fsS -X POST "$URL/v1/developer/api-keys" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' -d '{"name":"e2e"}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])')"
out="$(curl -fsS -N -m 90 "$URL/v1/chat/completions" -H "Authorization: Bearer $key" -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"stream\":true,\"max_tokens\":32,\"messages\":[{\"role\":\"user\",\"content\":\"Say hello in five words.\"}]}")"
echo "$out" | grep -q 'data: \[DONE\]' || die "stream did not finish: $out"
text="$(echo "$out" | sed -n 's/^data: //p' | grep -v DONE | python3 -c '
import json,sys
print("".join((json.loads(l)["choices"][0]["delta"].get("content") or "") for l in sys.stdin if l.strip() and json.loads(l).get("choices")))')"
ok "OpenAI-compatible stream: \"$text\""

echo "== phone as a worker (app worker code; llama-server stands in for llama.rn)"
if [ -n "${LIVE_LLAMA_URL:-}" ]; then
  (cd apps/mobile && LIVE_COORDINATOR_URL="$URL" LIVE_LLAMA_URL="$LIVE_LLAMA_URL" LIVE_MODEL="$MODEL" \
    npx jest __tests__/liveMobileWorker.test.ts 2>&1 | grep -E 'worker_kind|Tests:|✓|✕|●' | cut -c1-200)
else
  warn "skipped: set LIVE_LLAMA_URL to a llama-server serving $MODEL (make phone-runtime)"
fi

#!/usr/bin/env bash
# Diagnoses the local environment. Exit status is non-zero if anything
# required is missing; optional items only warn.
source "$(dirname "$0")/lib.sh"
problems=0
need() { if command -v "$1" >/dev/null; then ok "$1 $($2 2>&1 | head -1)"; else fail "$1 not found ($3)"; problems=$((problems+1)); fi; }
opt()  { if command -v "$1" >/dev/null; then ok "$1 $($2 2>&1 | head -1)"; else warn "$1 not found ($3)"; fi; }

echo "Toolchain"
need go "go version" "https://go.dev/dl, 1.24+"
need node "node --version" "Node 20+"
need npm "npm --version" "ships with Node"
opt docker "docker --version" "needed for make infra-up / compose"
opt psql "psql --version" "useful for debugging"
opt llama-server "llama-server --version" "or set LLAMA_SERVER_BIN; make worker-llama builds it"
opt nvidia-smi "nvidia-smi -L" "no NVIDIA GPU detected; workers run on CPU"

echo; echo "Configuration"
if [ -f .env ]; then
  ok ".env present"
  perm="$(stat -c %a .env 2>/dev/null || stat -f %Lp .env)"
  [ "$perm" = "600" ] || warn ".env permissions are $perm; run chmod 600 .env"
  if git ls-files --error-unmatch .env >/dev/null 2>&1; then fail ".env is tracked by git!"; problems=$((problems+1)); fi
else
  fail ".env missing (run make setup)"; problems=$((problems+1))
fi
for d in apps/mobile; do
  [ -d "$d/node_modules" ] && ok "$d dependencies installed" || warn "$d/node_modules missing (make install)"
done

echo; echo "Services"
load_env
if [ -n "${DATABASE_URL:-}" ]; then
  if out="$(go run ./backend/cmd/coordinator check 2>&1)"; then ok "$out"; else warn "coordinator check: ${out##*error: }"; fi
fi
url="${COORDINATOR_URL:-http://localhost:8080}"
if curl -fsS -m 2 "$url/healthz" >/dev/null 2>&1; then
  ok "coordinator reachable at $url"
  status="$(curl -fsS -m 2 "$url/v1/network/status" || true)"
  echo "   ${c_dim}network: $status${c_off}"
else
  warn "coordinator not running at $url (make dev)"
fi
echo
[ "$problems" -eq 0 ] && ok "doctor: no blocking problems" || { fail "doctor: $problems blocking problem(s)"; exit 1; }

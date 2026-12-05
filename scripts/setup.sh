#!/usr/bin/env bash
# First-time setup: create .env with fresh secrets (never overwrites an
# existing one), install dependencies, and show what to run next.
source "$(dirname "$0")/lib.sh"

if [ -f .env ]; then
  ok ".env exists; leaving it unchanged"
else
  command -v openssl >/dev/null || die "openssl is required to generate secrets"
  pg_pw="$(openssl rand -hex 16)"
  token_secret="$(openssl rand -hex 32)"
  signing_key="$(go run ./backend/cmd/coordinator keygen)"
  sed -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=${pg_pw}|" \
      -e "s|^ACCESS_TOKEN_SECRET=.*|ACCESS_TOKEN_SECRET=${token_secret}|" \
      -e "s|^COORDINATOR_SIGNING_KEY=.*|COORDINATOR_SIGNING_KEY=${signing_key}|" \
      .env.example > .env
  chmod 600 .env
  ok "created .env with random secrets (mode 600, git-ignored)"
fi

"$ROOT/scripts/install.sh"
echo
ok "setup complete. Next:"
echo "   make infra-up     # postgres + redis in Docker"
echo "   make dev          # coordinator on :8080"
echo "   make doctor       # check everything"

#!/usr/bin/env bash
# Security checks: committed secrets, Go vulnerabilities (govulncheck),
# npm advisories, and repository hygiene. Exits non-zero on findings.
source "$(dirname "$0")/lib.sh"
findings=0

echo "== secrets in tracked files"
if command -v gitleaks >/dev/null; then
  gitleaks detect --no-banner --redact && ok "gitleaks: clean" || findings=$((findings+1))
else
  patterns=(
    '-----BEGIN [A-Z ]*PRIVATE KEY-----'
    'cai_sk_[A-Za-z0-9_-]{20,}'
    'AKIA[0-9A-Z]{16}'
    'ghp_[A-Za-z0-9]{30,}'
    'sk-[A-Za-z0-9]{32,}'
    '(ACCESS_TOKEN_SECRET|COORDINATOR_SIGNING_KEY|POSTGRES_PASSWORD)=[A-Za-z0-9+/_-]{8,}'
  )
  hits=""
  for p in "${patterns[@]}"; do
    h="$(git ls-files -z | xargs -0 grep -nIE -e "$p" -- 2>/dev/null | grep -v '^scripts/security-check.sh:' || true)"
    [ -n "$h" ] && hits+="$h"$'\n'
  done
  if [ -n "$hits" ]; then fail "possible secrets:"; echo "$hits" | sed 's/=.*/=<redacted>/' ; findings=$((findings+1)); else ok "no secret patterns in tracked files"; fi
fi
for f in .env apps/mobile/.env workers/gpu-worker/.env; do
  if git ls-files --error-unmatch "$f" >/dev/null 2>&1; then fail "$f is tracked by git"; findings=$((findings+1)); fi
done
if git ls-files | grep -qE '\.(gguf|key|pem)$|worker\.key$'; then fail "model/key files are tracked"; findings=$((findings+1)); else ok "no keys or model weights tracked"; fi

echo "== Go vulnerabilities"
tc="$(sed -n "s/^toolchain //p" go.mod)"  # build the scanner with the project toolchain
if out="$(GOTOOLCHAIN="${tc:-auto}" go run golang.org/x/vuln/cmd/govulncheck@v1.10.0 ./... 2>&1)"; then
  ok "govulncheck: $(echo "$out" | tail -1)"
elif echo "$out" | grep -qiE 'dial|proxy|403|timeout|no such host|fetching vulnerabilities'; then
  warn "govulncheck could not reach its database (network policy); not checked"
else
  echo "$out" | tail -30; fail "govulncheck found issues"; findings=$((findings+1))
fi

echo "== npm advisories (production dependencies)"
for app in apps/mobile apps/web; do
  [ -f "$app/package-lock.json" ] || continue
  if out="$(cd "$app" && npm audit --omit=dev --audit-level=high 2>&1)"; then
    ok "$app: $(echo "$out" | grep -iE "vulnerabilit" | tail -1) (none high/critical)"
  elif echo "$out" | grep -qiE 'ENOTFOUND|403|audit endpoint|network'; then
    warn "$app: npm audit endpoint unreachable; not checked"
  else
    echo "$out" | tail -20; fail "$app: high-severity advisories"; findings=$((findings+1))
  fi
done

echo
[ "$findings" -eq 0 ] && ok "security-check passed" || { fail "security-check: $findings finding(s)"; exit 1; }

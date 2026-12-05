#!/usr/bin/env bash
# Installs Go and JavaScript dependencies for every component present.
source "$(dirname "$0")/lib.sh"
go mod download && ok "go modules"
for app in apps/mobile apps/web; do
  if [ -f "$app/package.json" ]; then
    (cd "$app" && npm ci --no-audit --no-fund >/dev/null) && ok "npm ci $app"
  fi
done

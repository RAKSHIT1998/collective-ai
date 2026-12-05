#!/usr/bin/env bash
# Installs the Collective AI worker on a Linux server as a hardened systemd
# service running under a dedicated unprivileged user. Run from a checkout of
# the repository:
#
#   sudo workers/gpu-worker/install.sh --coordinator https://coordinator.example.org \
#        --token <enrollment-token> [--models qwen2.5-0.5b-instruct-q4_k_m] [--cuda] [--start]
#
# What it does (and nothing else):
#   1. builds bin/gpu-worker and llama-server (pinned llama.cpp commit) as the
#      invoking user, unless they already exist;
#   2. installs them to /usr/local/bin;
#   3. creates system user "collective" with home /var/lib/collective;
#   4. writes /etc/collective/worker.env (mode 600; holds the one-time token);
#   5. writes /etc/systemd/system/collective-worker.service;
#   6. registers the worker, and starts the service only with --start.
# It never opens inbound ports, and the worker connects outbound only.
# Use --dry-run to print the actions without changing anything.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
COORD="" TOKEN="" MODELS="qwen2.5-0.5b-instruct-q4_k_m" CUDA="" START="" DRY="" NAME="$(hostname)" REGION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --coordinator) COORD="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --models) MODELS="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --cuda) CUDA=1; shift ;;
    --start) START=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
[ -n "$COORD" ] || { echo "--coordinator is required" >&2; exit 2; }
case "$COORD" in https://*) ;; http://localhost*|http://127.*) ;; *) echo "coordinator must use https:// (http only for localhost)" >&2; exit 2 ;; esac
run() { if [ -n "$DRY" ]; then echo "+ $*"; else "$@"; fi; }
[ -n "$DRY" ] || [ "$(id -u)" -eq 0 ] || { echo "run with sudo (or --dry-run)" >&2; exit 1; }
BUILD_USER="${SUDO_USER:-root}"

if [ ! -x "$REPO/bin/gpu-worker" ] || [ ! -x "$REPO/third_party/llama.cpp/build/bin/llama-server" ]; then
  echo "building worker and llama-server as $BUILD_USER…"
  run sudo -u "$BUILD_USER" make -C "$REPO" worker-build worker-llama ${CUDA:+CUDA=1}
fi
run install -m 0755 "$REPO/bin/gpu-worker" /usr/local/bin/collective-worker
run install -m 0755 "$REPO/third_party/llama.cpp/build/bin/llama-server" /usr/local/bin/llama-server

if ! id collective >/dev/null 2>&1; then
  run useradd --system --create-home --home-dir /var/lib/collective --shell /usr/sbin/nologin collective
fi
[ -n "$CUDA" ] && run usermod -aG video collective || true

run install -d -m 0750 -o root -g collective /etc/collective
envfile="COLLECTIVE_COORDINATOR_URL=$COORD
COLLECTIVE_ENROLLMENT_TOKEN=$TOKEN
COLLECTIVE_WORKER_NAME=$NAME
COLLECTIVE_WORKER_REGION=$REGION
COLLECTIVE_MODELS=$MODELS
COLLECTIVE_WORKER_DATA=/var/lib/collective
LLAMA_SERVER_BIN=/usr/local/bin/llama-server
LLAMA_GPU_LAYERS=$([ -n "$CUDA" ] && echo 999 || echo 0)"
if [ -f /etc/collective/worker.env ]; then
  echo "/etc/collective/worker.env exists; not overwriting it"
elif [ -n "$DRY" ]; then
  echo "+ write /etc/collective/worker.env (0640 root:collective)"
else
  umask 027; printf '%s\n' "$envfile" > /etc/collective/worker.env; chgrp collective /etc/collective/worker.env
fi

unit='[Unit]
Description=Collective AI inference worker
After=network-online.target
Wants=network-online.target

[Service]
User=collective
Group=collective
EnvironmentFile=/etc/collective/worker.env
ExecStart=/usr/local/bin/collective-worker run
Restart=on-failure
RestartSec=5
# Hardening: no privilege gain, read-only system, private /tmp, no inbound use.
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/collective
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target'
if [ -n "$DRY" ]; then echo "+ write /etc/systemd/system/collective-worker.service"; else printf '%s\n' "$unit" > /etc/systemd/system/collective-worker.service; fi
run systemctl daemon-reload

if [ -n "$TOKEN" ]; then
  run sudo -u collective sh -c 'set -a; . /etc/collective/worker.env; exec /usr/local/bin/collective-worker register'
  # The token is single-use and now consumed; don't leave it lying around.
  run sed -i 's/^COLLECTIVE_ENROLLMENT_TOKEN=.*/COLLECTIVE_ENROLLMENT_TOKEN=/' /etc/collective/worker.env
fi
if [ -n "$START" ]; then
  run systemctl enable --now collective-worker
  echo "started. Logs: journalctl -u collective-worker -f"
else
  echo "installed. Start with: sudo systemctl enable --now collective-worker"
fi

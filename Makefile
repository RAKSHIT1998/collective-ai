# Collective AI — developer commands. `make help` lists them.
# Every target runs real tooling; nothing here is a placeholder.
SHELL := /usr/bin/env bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help

ROOT      := $(abspath .)
BIN       := $(ROOT)/bin
MOBILE    := apps/mobile
WEB       := apps/web
COMPOSE   := docker compose --env-file .env -f infrastructure/compose/docker-compose.yml
LOAD_ENV  := set -a; [ -f .env ] && . ./.env; set +a;
LLAMA_DIR := third_party/llama.cpp
LLAMA_COMMIT ?= a105b192467c08611c1a00aec4f322bb947275ee
LLAMA_SERVER ?= $(ROOT)/$(LLAMA_DIR)/build/bin/llama-server

.PHONY: help
help: ## Show this help
	@awk 'BEGIN{FS=":.*## "} /^[a-zA-Z0-9_-]+:.*## /{printf "  \033[36m%-22s\033[0m %s\n",$$1,$$2} /^##@/{printf "\n\033[1m%s\033[0m\n",substr($$0,5)}' $(MAKEFILE_LIST)

##@ Setup
.PHONY: setup install doctor
setup: ## First-time setup: .env with random secrets (never overwritten) + dependencies
	@scripts/setup.sh
install: ## Install Go and npm dependencies
	@scripts/install.sh
doctor: ## Diagnose toolchain, configuration and running services
	@scripts/doctor.sh

##@ Infrastructure (Docker)
.PHONY: infra-up infra-down infra-reset infra-logs infra-status compose-up compose-worker compose-down docker-build
infra-up: ## Start postgres + redis
	$(COMPOSE) up -d --wait postgres redis
infra-down: ## Stop postgres + redis (data kept)
	$(COMPOSE) down
infra-reset: ## Stop and DELETE local database volumes (asks first)
	@read -r -p "Delete local postgres data? [y/N] " a; [ "$$a" = y ] && $(COMPOSE) down -v || echo "cancelled"
infra-logs: ## Follow infrastructure logs
	$(COMPOSE) logs -f
infra-status: ## Show container status
	$(COMPOSE) ps
compose-up: ## Run postgres + redis + coordinator in containers
	$(COMPOSE) --profile app up -d --build --wait
compose-worker: ## Also run a containerised worker (needs COLLECTIVE_ENROLLMENT_TOKEN)
	@[ -n "$${COLLECTIVE_ENROLLMENT_TOKEN:-}" ] || { echo "set COLLECTIVE_ENROLLMENT_TOKEN (make worker-token)"; exit 1; }
	COLLECTIVE_ENROLLMENT_TOKEN=$$COLLECTIVE_ENROLLMENT_TOKEN $(COMPOSE) --profile app --profile worker up -d --build
compose-down: ## Stop all compose services
	$(COMPOSE) --profile app --profile worker down
docker-build: ## Build coordinator and worker images
	docker build -f infrastructure/docker/coordinator.Dockerfile -t collective/coordinator:dev .
	docker build -f infrastructure/docker/relay.Dockerfile -t collective/relay:dev .
	docker build -f infrastructure/docker/gpu-worker.Dockerfile --build-arg LLAMA_CPP_COMMIT=$(LLAMA_COMMIT) -t collective/gpu-worker:dev .

##@ Backend (coordinator)
.PHONY: relay-build relay-run backend-build backend-run backend-migrate backend-seed backend-check backend-test backend-lint backend-admin
backend-build: ## Build the coordinator binary into bin/
	go build -trimpath -o $(BIN)/coordinator ./backend/cmd/coordinator
relay-build: ## Build the independent community relay into bin/
	go build -trimpath -o $(BIN)/relay ./backend/cmd/relay
relay-run: relay-build ## Run an independent community relay (needs DATABASE_URL; see docs/community.md)
	$(LOAD_ENV) $(BIN)/relay serve
backend-run: backend-build ## Run the coordinator (migrates and seeds on start)
	$(LOAD_ENV) $(BIN)/coordinator serve
backend-migrate: ## Apply database migrations
	$(LOAD_ENV) go run ./backend/cmd/coordinator migrate
backend-seed: ## Seed the verified model catalogue
	$(LOAD_ENV) go run ./backend/cmd/coordinator seed
backend-check: ## Readiness: config, postgres, migrations, redis
	$(LOAD_ENV) go run ./backend/cmd/coordinator check
backend-admin: ## Grant admin to an existing user: make backend-admin EMAIL=you@example.com
	@[ -n "$(EMAIL)" ] || { echo "usage: make backend-admin EMAIL=..."; exit 1; }
	$(LOAD_ENV) go run ./backend/cmd/coordinator make-admin "$(EMAIL)"
backend-test: ## Unit tests (Go)
	go test ./backend/internal/... ./network/... ./workers/...
backend-lint: ## gofmt + go vet
	@out="$$(gofmt -l backend network workers)"; [ -z "$$out" ] || { echo "gofmt needed:"; echo "$$out"; exit 1; }
	go vet ./...

##@ Worker
.PHONY: worker-build worker-llama worker-register worker-run worker-status worker-token
worker-build: ## Build the worker binary into bin/
	go build -trimpath -o $(BIN)/gpu-worker ./workers/gpu-worker
worker-llama: ## Build llama.cpp's llama-server at the pinned commit (CPU; add CUDA=1 for NVIDIA)
	@if [ ! -d $(LLAMA_DIR)/.git ]; then git clone --filter=blob:none https://github.com/ggml-org/llama.cpp.git $(LLAMA_DIR); fi
	cd $(LLAMA_DIR) && git fetch -q origin $(LLAMA_COMMIT) && git checkout -q $(LLAMA_COMMIT)
	cmake -S $(LLAMA_DIR) -B $(LLAMA_DIR)/build -DCMAKE_BUILD_TYPE=Release -DLLAMA_BUILD_TESTS=OFF -DGGML_CUDA=$(if $(CUDA),ON,OFF)
	cmake --build $(LLAMA_DIR)/build --target llama-server -j
worker-token: ## Create an enrollment token: make worker-token EMAIL=... PASSWORD=...
	@scripts/worker-token.sh
worker-register: worker-build ## Register this machine (needs COLLECTIVE_ENROLLMENT_TOKEN)
	LLAMA_SERVER_BIN=$(LLAMA_SERVER) $(BIN)/gpu-worker register
worker-run: worker-build ## Run the worker against COLLECTIVE_COORDINATOR_URL (default localhost:8080)
	LLAMA_SERVER_BIN=$(LLAMA_SERVER) $(BIN)/gpu-worker run
worker-status: worker-build ## Show worker identity, hardware and coordinator reachability
	LLAMA_SERVER_BIN=$(LLAMA_SERVER) $(BIN)/gpu-worker status

##@ Frontend
.PHONY: frontend-install frontend-test frontend-typecheck frontend-bundle mobile-start web-dev web-build
frontend-install: ## npm ci for the apps
	@scripts/install.sh
frontend-typecheck: ## TypeScript checks
	cd $(MOBILE) && npx tsc --noEmit
	@if [ -f $(WEB)/package.json ]; then cd $(WEB) && npx tsc --noEmit; fi
frontend-test: ## Mobile unit tests (Jest)
	cd $(MOBILE) && npx jest
frontend-bundle: ## Build production JS bundles for Android and iOS (proves the app compiles)
	cd $(MOBILE) && npx expo export --platform android --platform ios --output-dir dist
mobile-start: ## Start Metro for a development build (llama.rn requires a dev build, not Expo Go)
	cd $(MOBILE) && npx expo start --dev-client
web-dev: ## Run the web dashboard on :3000
	cd $(WEB) && npm run dev
web-build: ## Production build of the web dashboard
	cd $(WEB) && npm run build

##@ Everyday
.PHONY: dev build test lint integration-test e2e security-check production-check clean
dev: ## Start infra (if Docker is available) and run the coordinator
	@if command -v docker >/dev/null && docker info >/dev/null 2>&1; then $(MAKE) --no-print-directory infra-up; else echo "docker unavailable: using already-running postgres/redis from .env"; fi
	@$(MAKE) --no-print-directory backend-run
build: backend-build relay-build worker-build ## Build all binaries (and the web dashboard if present)
	@if [ -f $(WEB)/package.json ]; then $(MAKE) --no-print-directory web-build; fi
test: backend-test frontend-test ## Unit tests for everything
lint: backend-lint frontend-typecheck ## Static checks for everything
integration-test: ## Coordinator integration tests (WIPES TEST_DATABASE_URL; uses redis DB 15)
	$(LOAD_ENV) [ -n "$${TEST_DATABASE_URL:-}" ] || { echo "TEST_DATABASE_URL not set"; exit 1; }; \
	REDIS_URL="$${REDIS_URL%/*}/15" go test -count=1 ./backend/tests/...
e2e: ## Live end-to-end check against a running coordinator + worker (+ phone worker if LIVE_LLAMA_URL is set)
	@scripts/e2e.sh
sim: ## Fleet simulation: 8 simulated phones, 2 coordinators (B killed mid-run), faults injected, DB audit (dev only)
	@scripts/sim.sh
phone-runtime: ## Serve the worker's verified model on 127.0.0.1:8091 as the llama.rn stand-in for the phone-worker test
	$(LLAMA_SERVER) -m .worker-data/models/$(or $(LIVE_MODEL),qwen2.5-0.5b-instruct-q4_k_m).gguf --host 127.0.0.1 --port 8091 -c 4096
security-check: ## Secret scan, Go vulnerability scan, npm audit
	@scripts/security-check.sh
production-check: ## Refuse unsafe production configuration (reads env; contacts nothing)
	$(LOAD_ENV) go run ./backend/cmd/coordinator production-check
clean: ## Remove build outputs
	rm -rf $(BIN) $(MOBILE)/dist $(WEB)/.next

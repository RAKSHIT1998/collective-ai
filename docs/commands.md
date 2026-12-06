# Command reference

Run `make help` for the live list. All targets were exercised in development.

| Target | What it does |
|---|---|
| `setup` | Creates `.env` with random secrets (mode 600) if missing; installs deps |
| `install` | `go mod download`, `npm ci` for apps |
| `doctor` | Toolchain, config and service diagnostics |
| `infra-up` / `infra-down` / `infra-reset` / `infra-logs` / `infra-status` | Postgres + Redis via Docker Compose (`reset` asks before deleting data) |
| `compose-up` / `compose-worker` / `compose-down` | Full stack in containers |
| `docker-build` | Build coordinator and worker images |
| `backend-build` / `backend-run` | Build / run the coordinator |
| `relay-build` / `relay-run` | Build / run an independent community relay (`DATABASE_URL` required) |
| `backend-migrate` / `backend-seed` / `backend-check` / `backend-admin EMAIL=` | DB migrations, catalogue seed, readiness, grant admin |
| `backend-test` / `backend-lint` | Go unit tests; gofmt + vet |
| `worker-build` / `worker-llama [CUDA=1]` | Worker binary; llama-server at the pinned commit |
| `worker-token` / `worker-register` / `worker-run` / `worker-status` | Enroll and run a worker |
| `frontend-typecheck` / `frontend-test` / `frontend-bundle` | Mobile + web types, Jest, Android/iOS JS bundles |
| `mobile-start` | Metro for a development build |
| `web-dev` / `web-build` | Web console |
| `dev` | Infra (if Docker available) + coordinator |
| `build` / `test` / `lint` | Everything |
| `integration-test` | Coordinator integration tests (wipes `TEST_DATABASE_URL`) |
| `e2e` | Live end-to-end against running coordinator + worker |
| `security-check` | Secret scan, govulncheck, npm audit |
| `production-check` | Refuses unsafe production configuration |
| `clean` | Remove build outputs |

Coordinator subcommands: `serve`, `migrate`, `seed`, `check`,
`production-check`, `healthcheck`, `make-admin <email>`, `keygen`.
Worker subcommands: `register`, `run`, `status`.

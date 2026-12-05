-- Collective AI core schema. All timestamps are timestamptz (stored UTC).
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------- identity
CREATE TABLE users (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email          citext NOT NULL UNIQUE,
    password_hash  text   NOT NULL,
    display_name   text   NOT NULL DEFAULT '',
    role           text   NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
    plan           text   NOT NULL DEFAULT 'free',
    status         text   NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleted')),
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    deleted_at     timestamptz
);

CREATE TABLE admin_users (
    user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    granted_by  uuid REFERENCES users(id),
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_hash  bytea NOT NULL UNIQUE,
    user_agent          text NOT NULL DEFAULT '',
    ip                  inet,
    created_at          timestamptz NOT NULL DEFAULT now(),
    expires_at          timestamptz NOT NULL,
    revoked_at          timestamptz
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

CREATE TABLE devices (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key    bytea NOT NULL UNIQUE,
    platform      text NOT NULL CHECK (platform IN ('android','ios','web','desktop')),
    name          text NOT NULL DEFAULT '',
    app_version   text NOT NULL DEFAULT '',
    capabilities  jsonb NOT NULL DEFAULT '{}',
    last_seen_at  timestamptz,
    revoked_at    timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX devices_user_idx ON devices(user_id);

CREATE TABLE contributor_preferences (
    device_id           uuid PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
    enabled             boolean NOT NULL DEFAULT false,
    wifi_only           boolean NOT NULL DEFAULT true,
    charging_required   boolean NOT NULL DEFAULT true,
    min_battery_pct     int NOT NULL DEFAULT 50 CHECK (min_battery_pct BETWEEN 0 AND 100),
    max_thermal_state   text NOT NULL DEFAULT 'fair' CHECK (max_thermal_state IN ('nominal','fair','serious')),
    max_cpu_pct         int NOT NULL DEFAULT 60 CHECK (max_cpu_pct BETWEEN 5 AND 100),
    max_memory_pct      int NOT NULL DEFAULT 40 CHECK (max_memory_pct BETWEEN 5 AND 90),
    max_daily_minutes   int NOT NULL DEFAULT 60 CHECK (max_daily_minutes BETWEEN 0 AND 1440),
    allowed_models      text[] NOT NULL DEFAULT '{}',
    hours_start         smallint CHECK (hours_start BETWEEN 0 AND 23),
    hours_end           smallint CHECK (hours_end BETWEEN 0 AND 23),
    updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Append-only record of every consent decision.
CREATE TABLE consent_records (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    consent_type    text NOT NULL CHECK (consent_type IN ('shared_inference','compute_contribution','analytics','advertising')),
    granted         boolean NOT NULL,
    policy_version  text NOT NULL,
    source          text NOT NULL DEFAULT '',
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consent_user_type_idx ON consent_records(user_id, consent_type, created_at DESC);

-- ---------------------------------------------------------------- models
CREATE TABLE models (
    id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    slug                   text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9._-]{1,79}$'),
    name                   text NOT NULL,
    publisher              text NOT NULL,
    description            text NOT NULL DEFAULT '',
    license                text NOT NULL,
    license_url            text NOT NULL DEFAULT '',
    commercial_use         boolean NOT NULL DEFAULT false,
    parameter_count        bigint NOT NULL,
    format                 text NOT NULL DEFAULT 'gguf',
    quantization           text NOT NULL,
    size_bytes             bigint NOT NULL CHECK (size_bytes > 0),
    sha256                 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    download_url           text NOT NULL,
    source_repo            text NOT NULL,
    source_revision        text NOT NULL,
    context_length         int NOT NULL,
    required_ram_mb        int NOT NULL,
    platforms              text[] NOT NULL DEFAULT '{}',
    chat_template          text NOT NULL DEFAULT '',
    status                 text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','deprecated')),
    price_input_per_mtok   bigint NOT NULL DEFAULT 0 CHECK (price_input_per_mtok >= 0),
    price_output_per_mtok  bigint NOT NULL DEFAULT 0 CHECK (price_output_per_mtok >= 0),
    created_at             timestamptz NOT NULL DEFAULT now(),
    updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE device_models (
    device_id    uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    model_id     uuid NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    installed_at timestamptz NOT NULL DEFAULT now(),
    verified     boolean NOT NULL DEFAULT false,
    PRIMARY KEY (device_id, model_id)
);

-- ---------------------------------------------------------------- workers
CREATE TABLE worker_enrollment_tokens (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash  bytea NOT NULL UNIQUE,
    label       text NOT NULL DEFAULT '',
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workers (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id          uuid REFERENCES devices(id) ON DELETE SET NULL,
    kind               text NOT NULL CHECK (kind IN ('gpu_server','mobile','desktop')),
    public_key         bytea NOT NULL UNIQUE,
    name               text NOT NULL,
    region             text NOT NULL DEFAULT '',
    status             text NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','suspended','revoked')),
    max_concurrency    int NOT NULL DEFAULT 1 CHECK (max_concurrency BETWEEN 1 AND 64),
    hardware           jsonb NOT NULL DEFAULT '{}',
    thermal_state      text NOT NULL DEFAULT 'unknown',
    accepting          boolean NOT NULL DEFAULT false,
    last_heartbeat_at  timestamptz,
    -- Coordinator-measured statistics (never worker-reported).
    jobs_completed     bigint NOT NULL DEFAULT 0,
    jobs_failed        bigint NOT NULL DEFAULT 0,
    leases_expired     bigint NOT NULL DEFAULT 0,
    observed_tps       double precision NOT NULL DEFAULT 0,
    observed_ttft_ms   double precision NOT NULL DEFAULT 0,
    created_at         timestamptz NOT NULL DEFAULT now(),
    revoked_at         timestamptz
);
CREATE INDEX workers_status_idx ON workers(status, last_heartbeat_at DESC);

CREATE TABLE worker_models (
    worker_id    uuid NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
    model_id     uuid NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    reported_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (worker_id, model_id)
);

CREATE TABLE worker_heartbeats (
    id         bigserial PRIMARY KEY,
    worker_id  uuid NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
    metrics    jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX worker_heartbeats_idx ON worker_heartbeats(worker_id, created_at DESC);

-- ---------------------------------------------------------------- chat
CREATE TABLE conversations (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title       text NOT NULL DEFAULT 'New conversation',
    privacy     text NOT NULL DEFAULT 'local_only' CHECK (privacy IN ('local_only','shared_allowed')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user_idx ON conversations(user_id, updated_at DESC);

-- ---------------------------------------------------------------- developer
CREATE TABLE api_keys (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name                text NOT NULL,
    prefix              text NOT NULL,
    key_hash            bytea NOT NULL UNIQUE,
    rate_limit_per_min  int NOT NULL DEFAULT 60 CHECK (rate_limit_per_min BETWEEN 1 AND 10000),
    created_at          timestamptz NOT NULL DEFAULT now(),
    last_used_at        timestamptz,
    revoked_at          timestamptz
);
CREATE INDEX api_keys_user_idx ON api_keys(user_id);

-- ---------------------------------------------------------------- inference
CREATE TABLE inference_jobs (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    api_key_id          uuid REFERENCES api_keys(id) ON DELETE SET NULL,
    conversation_id     uuid REFERENCES conversations(id) ON DELETE SET NULL,
    model_id            uuid NOT NULL REFERENCES models(id),
    status              text NOT NULL CHECK (status IN ('CREATED','QUEUED','ASSIGNED','ACCEPTED','RUNNING','COMPLETED','EXPIRED','FAILED','RETRYING','CANCELLED')),
    idempotency_key     text NOT NULL,
    request             jsonb NOT NULL,
    max_tokens          int NOT NULL CHECK (max_tokens BETWEEN 1 AND 8192),
    priority            int NOT NULL DEFAULT 0,
    attempts            int NOT NULL DEFAULT 0,
    max_attempts        int NOT NULL DEFAULT 3,
    lease_epoch         bigint NOT NULL DEFAULT 0,
    assigned_worker_id  uuid REFERENCES workers(id) ON DELETE SET NULL,
    excluded_workers    uuid[] NOT NULL DEFAULT '{}',
    output_text         text NOT NULL DEFAULT '',
    finish_reason       text,
    prompt_tokens       int NOT NULL DEFAULT 0,
    completion_tokens   int NOT NULL DEFAULT 0,
    credits_reserved    bigint NOT NULL DEFAULT 0,
    credits_charged     bigint NOT NULL DEFAULT 0,
    error               text,
    queue_deadline      timestamptz NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    queued_at           timestamptz,
    started_at          timestamptz,
    first_token_at      timestamptz,
    completed_at        timestamptz,
    updated_at          timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, idempotency_key)
);
CREATE INDEX inference_jobs_queue_idx ON inference_jobs(priority DESC, created_at) WHERE status = 'QUEUED';
CREATE INDEX inference_jobs_user_idx ON inference_jobs(user_id, created_at DESC);
CREATE INDEX inference_jobs_worker_idx ON inference_jobs(assigned_worker_id) WHERE status IN ('ASSIGNED','ACCEPTED','RUNNING');

CREATE TABLE messages (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role             text NOT NULL CHECK (role IN ('system','user','assistant')),
    content          text NOT NULL,
    model_slug       text NOT NULL DEFAULT '',
    source           text NOT NULL DEFAULT 'shared' CHECK (source IN ('local','shared')),
    job_id           uuid REFERENCES inference_jobs(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conv_idx ON messages(conversation_id, created_at);

CREATE TABLE job_attempts (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id       uuid NOT NULL REFERENCES inference_jobs(id) ON DELETE CASCADE,
    worker_id    uuid NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
    attempt_no   int NOT NULL,
    status       text NOT NULL CHECK (status IN ('ASSIGNED','ACCEPTED','RUNNING','COMPLETED','FAILED','EXPIRED','REJECTED','CANCELLED')),
    score        double precision NOT NULL DEFAULT 0,
    error        text,
    started_at   timestamptz NOT NULL DEFAULT now(),
    ended_at     timestamptz,
    UNIQUE (job_id, attempt_no)
);

CREATE TABLE job_leases (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id         uuid NOT NULL REFERENCES inference_jobs(id) ON DELETE CASCADE,
    worker_id      uuid NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
    fencing_token  bigint NOT NULL,
    signed_lease   jsonb NOT NULL,
    issued_at      timestamptz NOT NULL DEFAULT now(),
    expires_at     timestamptz NOT NULL,
    released_at    timestamptz,
    UNIQUE (job_id, fencing_token)
);
CREATE INDEX job_leases_active_idx ON job_leases(expires_at) WHERE released_at IS NULL;
CREATE INDEX job_leases_worker_idx ON job_leases(worker_id) WHERE released_at IS NULL;

-- Ordered, durable job event log. Streams replay from here, so a client can
-- reconnect with ?after=<seq> and recover everything it missed.
CREATE TABLE job_events (
    id          bigserial PRIMARY KEY,
    job_id      uuid NOT NULL REFERENCES inference_jobs(id) ON DELETE CASCADE,
    seq         int NOT NULL,
    type        text NOT NULL CHECK (type IN ('status','delta','usage','error')),
    data        jsonb NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (job_id, seq)
);

-- ---------------------------------------------------------------- credits
CREATE TABLE credit_accounts (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_user_id  uuid UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
    kind           text NOT NULL DEFAULT 'user' CHECK (kind IN ('user','platform')),
    balance        bigint NOT NULL DEFAULT 0,
    reserved       bigint NOT NULL DEFAULT 0 CHECK (reserved >= 0),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    CHECK (kind = 'platform' OR balance >= 0)
);

-- Append-only ledger. Corrections are compensating entries, never edits.
CREATE TABLE credit_ledger (
    id               bigserial PRIMARY KEY,
    account_id       uuid NOT NULL REFERENCES credit_accounts(id),
    amount           bigint NOT NULL CHECK (amount <> 0),
    kind             text NOT NULL CHECK (kind IN ('grant','charge','earn','platform_fee','reversal','adjustment','refund')),
    job_id           uuid REFERENCES inference_jobs(id) ON DELETE SET NULL,
    idempotency_key  text NOT NULL UNIQUE,
    balance_after    bigint NOT NULL,
    memo             text NOT NULL DEFAULT '',
    created_by       uuid REFERENCES users(id),
    reverses_id      bigint REFERENCES credit_ledger(id),
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX credit_ledger_account_idx ON credit_ledger(account_id, id DESC);

CREATE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;
CREATE TRIGGER credit_ledger_append_only BEFORE UPDATE OR DELETE ON credit_ledger
    FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE credit_holds (
    job_id      uuid PRIMARY KEY REFERENCES inference_jobs(id) ON DELETE CASCADE,
    account_id  uuid NOT NULL REFERENCES credit_accounts(id),
    amount      bigint NOT NULL CHECK (amount >= 0),
    status      text NOT NULL DEFAULT 'held' CHECK (status IN ('held','settled','released')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz
);

CREATE TABLE usage_records (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    api_key_id         uuid REFERENCES api_keys(id) ON DELETE SET NULL,
    job_id             uuid NOT NULL UNIQUE REFERENCES inference_jobs(id) ON DELETE CASCADE,
    model_id           uuid NOT NULL REFERENCES models(id),
    worker_id          uuid REFERENCES workers(id) ON DELETE SET NULL,
    prompt_tokens      int NOT NULL,
    completion_tokens  int NOT NULL,
    credits_charged    bigint NOT NULL,
    worker_reward      bigint NOT NULL,
    platform_fee       bigint NOT NULL,
    created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_user_idx ON usage_records(user_id, created_at DESC);

-- ---------------------------------------------------------------- audit
CREATE TABLE audit_logs (
    id               bigserial PRIMARY KEY,
    actor_user_id    uuid,
    actor_worker_id  uuid,
    action           text NOT NULL,
    target_type      text NOT NULL DEFAULT '',
    target_id        text NOT NULL DEFAULT '',
    ip               text NOT NULL DEFAULT '',
    request_id       text NOT NULL DEFAULT '',
    metadata         jsonb NOT NULL DEFAULT '{}',
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_created_idx ON audit_logs(created_at DESC);
CREATE INDEX audit_logs_actor_idx ON audit_logs(actor_user_id, created_at DESC);
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- The platform's own account receives platform fees.
INSERT INTO credit_accounts (kind, balance) VALUES ('platform', 0);

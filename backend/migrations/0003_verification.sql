-- Spot-check verification: a sample of paid, deterministic (temperature 0)
-- jobs is re-run on a worker of a different owner and the outputs compared.

ALTER TABLE inference_jobs ADD COLUMN verifies_job_id uuid REFERENCES inference_jobs(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX inference_jobs_verifies_idx ON inference_jobs(verifies_job_id) WHERE verifies_job_id IS NOT NULL;

ALTER TABLE workers
    ADD COLUMN verifications_passed int NOT NULL DEFAULT 0,
    ADD COLUMN verifications_failed int NOT NULL DEFAULT 0;

-- Verification jobs are owned by this account so they never appear in, or
-- are charged to, a real user's jobs and usage. It cannot sign in: it is
-- suspended and its password hash matches nothing.
INSERT INTO users (email, password_hash, display_name, status)
VALUES ('verification@system.invalid', '!', 'Verification (system)', 'suspended')
ON CONFLICT (email) DO NOTHING;

CREATE TABLE verification_checks (
    id                  bigserial PRIMARY KEY,
    job_id              uuid NOT NULL UNIQUE REFERENCES inference_jobs(id) ON DELETE CASCADE,
    worker_id           uuid REFERENCES workers(id) ON DELETE SET NULL,
    verify_job_id       uuid REFERENCES inference_jobs(id) ON DELETE SET NULL,
    verifier_worker_id  uuid REFERENCES workers(id) ON DELETE SET NULL,
    status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','match','mismatch','inconclusive')),
    similarity          real,
    created_at          timestamptz NOT NULL DEFAULT now(),
    resolved_at         timestamptz
);
CREATE INDEX verification_checks_worker_idx ON verification_checks(worker_id, created_at DESC);

-- A verification copy of someone's prompt lives only while it runs. Once
-- the copy reaches a final state its text is wiped (the comparison is done
-- before that, in the same transaction), and a check whose copy never
-- completed is marked inconclusive.
CREATE FUNCTION wipe_verification_copy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.verifies_job_id IS NOT NULL AND NEW.status IN ('COMPLETED','FAILED','CANCELLED','EXPIRED') THEN
        NEW.request := '{"erased":true}'::jsonb;
        NEW.output_text := '';
        NEW.error := NULL;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER inference_jobs_wipe_verification BEFORE UPDATE OF status ON inference_jobs
    FOR EACH ROW EXECUTE FUNCTION wipe_verification_copy();

CREATE FUNCTION finish_verification_copy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.verifies_job_id IS NOT NULL AND NEW.status IN ('COMPLETED','FAILED','CANCELLED','EXPIRED') THEN
        DELETE FROM job_events WHERE job_id = NEW.id AND type = 'delta';
        UPDATE verification_checks SET status = 'inconclusive', resolved_at = now()
            WHERE verify_job_id = NEW.id AND status = 'pending';
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER inference_jobs_finish_verification AFTER UPDATE OF status ON inference_jobs
    FOR EACH ROW EXECUTE FUNCTION finish_verification_copy();

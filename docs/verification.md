# Work verification (spot checks)

A worker could skip the model and return junk to collect credits. To catch
that, the coordinator re-runs a sample of jobs on a second worker and
compares the answers.

## How it works

1. A job completes. It is eligible for a check when:
   - it asked for `temperature: 0` (greedy decoding, so a correct worker's
     answer is reproducible);
   - its worker was paid (self-served jobs earn nothing, so there is
     nothing to gain by cheating).
2. With probability `VERIFY_SAMPLE_PERCENT` (default 5) the coordinator
   queues a **copy** of the request:
   - owned by a system account (`verification@system.invalid`, suspended,
     cannot sign in), so it never shows up in, or is charged to, the
     requester's jobs and usage;
   - low priority, so real jobs go first;
   - never assigned to a worker owned by the original worker's owner or by
     the requester.
3. When the copy completes, its answer is compared with the original
   (`backend/internal/verify`):
   - similarity is the larger of the shared opening run of words and the
     word overlap (Dice coefficient), after lower-casing and dropping
     punctuation;
   - **match** at ≥ 0.5, **mismatch** below 0.2, otherwise
     **inconclusive**; two very short answers (under 4 words) are
     inconclusive unless identical.
4. The result is recorded on the original worker:
   - a match adds to `verifications_passed`;
   - a mismatch adds to `verifications_failed` and counts as a failed job,
     which lowers the worker's reliability and so its share of work. It
     is also written to the audit log (`worker.verification_failed`).
   Admins see both counts in the console's Workers table. Nothing is
   suspended automatically: suspension is an admin decision.
5. The platform pays the verifying worker the normal reward from its own
   account. The requester pays once, for their own job. Every job's ledger
   entries still sum to zero.

## Privacy

A sampled prompt is seen by **two** workers instead of one. Both are bound by
the same contribution terms. The copy's text is wiped by a database trigger
the moment it reaches a final state (the comparison runs just before), and
only the verdict and the similarity score are kept. Erasing your shared
content cancels any queued copies; a copy already running is wiped when it
finishes.

## Limits

- Only temperature-0 jobs can be checked. A worker that cheats only on
  sampled (temperature > 0) jobs isn't caught.
- Greedy decoding on different hardware can drift apart after a while, so
  the comparison is graded rather than exact and a clever cheat that returns
  a plausible near-copy of a real answer could pass.
- The verifier is trusted as much as the original worker. A dishonest
  verifier can cause a false mismatch; that's why a mismatch only lowers
  reliability and alerts an admin instead of taking credits back.
- Each check is a whole extra job. At 100% sampling on a 4-core test VM,
  where every "device" shares the same CPU, jobs slowed down enough that 19
  of 30 expired in the fleet simulation. The default is 5%.

## Verification (2026-12-06)

- Unit tests for the comparison (`internal/verify`).
- Integration test (`backend/tests/verification_test.go`): an honest worker
  passes and a junk-returning worker fails; the mismatch is audited; the
  copy's text is wiped and the copy isn't the requester's job; the requester
  pays only for their own jobs; the verifier's owner is paid; every job is
  zero-sum; a temperature > 0 job is never copied.
- Live, fleet simulation with `VERIFY_SAMPLE_PERCENT=100`: 10 jobs answered
  by the simulated phones' llama.cpp runtime were re-run by the separate
  server worker (its own llama.cpp process, same GGUF). All 10 matched with
  similarity 1.0.

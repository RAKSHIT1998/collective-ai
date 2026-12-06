# Fleet simulation

`make sim` runs `apps/mobile/sim/fleet.sim.ts` and `scripts/sim.sh` against a
local development stack. **It simulates phones; it does not run on phones.**
Each simulated phone runs the app's real worker code
(`src/core/mobileWorker.ts`) and signs, verifies and streams exactly as a
device would. The model, however, runs in llama-server on the host CPU, and
the slower per-token delay of some profiles only imitates a slower phone.

## Setup

Two coordinators (`:8080`, `:8081`) sharing one PostgreSQL and one Redis, one
Go server worker, `make phone-runtime` on `:8091`. Three requesters submit 30
jobs, staggered 1.5 s apart, alternating coordinators. Each job is followed
from the *other* coordinator than it was submitted to.

| Simulated phone | Behaviour |
|---|---|
| pixel-steady, galaxy-steady | Always eligible |
| old-phone-slow | ~8× slower token rate |
| unplugs-at-25s | Gate closes at 25 s (unplugged) |
| flaky-wifi | 10 % of requests lost, 5 % of responses lost |
| dies-at-20s | Disappears without notice at 20 s (battery dies / app killed) |
| low-battery | Gate always closed |
| overheating | Reports thermal state `serious` |

At 30 s coordinator B is killed with SIGKILL and restarted 10 s later.

## Results (2026-12-05, after the fixes below)

- 30/30 jobs completed. In every job the streamed text equalled the stored text.
- Credits: all 30 jobs settled zero-sum (charge + earn + platform fee = 0);
  no credit holds left open.
- Coordinator B outage: 4 submissions and 2 streams failed over to
  coordinator A (same idempotency key, so no duplicate jobs).
- low-battery and overheating received no work.
- dies-at-20s: its 2 in-flight jobs expired and were reassigned.
- unplugs-at-25s declined 1 offer and then stopped receiving offers.
- flaky-wifi completed 6 jobs; 1 expired (see open issues).
- All jobs went to phones: with phones available the server worker is only
  a fallback, by design (`SCHEDULER_PREFER_MOBILE`).

### Re-run (2026-12-06, after accept retries, fairness and trial period)

- 30/30 completed, all zero-sum, no open holds.
- Every eligible phone got work: pixel-steady 12, galaxy-steady 6,
  flaky-wifi 4, old-phone-slow 3, unplugs-at-25s 3 (before it unplugged),
  dies-at-20s 2 (plus 1 expired when it vanished). low-battery and
  overheating got none, by design.
- The run before the trial-period fix gave 15 jobs to one phone and **none**
  to galaxy-steady, which was eligible the whole time (see fix 5).

## Bugs found and fixed

1. **Declines used up retries.** A phone declining an offer (unplugged, not
   on Wi-Fi) counted as one of a job's 3 attempts, so three ineligible phones
   in a row would fail a job nobody had tried to run. Declines no longer
   count. Offers are still bounded overall (4× the attempt limit). Covered by
   an integration test.
2. **Lost responses were not retried.** A worker that lost an output
   batch's response stopped, and the job waited for its 45 s lease to expire.
   Batches now carry a byte `offset`. The coordinator acknowledges a resent
   batch without applying it again, and refuses gaps (`offset_mismatch`).
   Both workers (phone and Go) resend up to 5 times. The Go worker also no
   longer sends two batches at once, which could reorder output. Covered by
   an integration test.
3. **Slow to report ineligibility.** A phone that became ineligible kept
   receiving offers until its next heartbeat. It now reports at once.
4. **Lost accept responses.** A worker whose accept reply was lost abandoned
   the job, which then waited for lease expiry. Accept is idempotent under the
   fencing token, so both workers now retry it (4 tries, backing off) and give
   up only on a 4xx.
5. **New phones were never tried.** A phone with no speed measurement scored
   0.3 for speed, could never beat phones that had one, and so never got
   measured. New workers are now scored optimistically for their first 3
   outcomes (full speed, reliability ≥ 0.9), and a fairness term lowers the
   score of workers that got many jobs in the last 10 minutes. Covered by unit
   tests.

## Open issues

- Work still leans to the fastest phone (12 of 30). Fairness is a score term,
  not a quota: a much better worker still wins. That is deliberate, for
  latency, but the weight may need tuning with real fleets.
- (Fixed since: the app now reads a signed coordinator list and fails over; see `docs/p2p.md`.)

## How decentralised is this?

**Not fully decentralised.** What the simulation shows is a *horizontally
scaled, centrally operated* network:

| Layer | Today |
|---|---|
| Compute | Decentralised in ownership: anyone can contribute a phone or server; workers connect out only |
| Coordinators | Several instances, interchangeable, survive the loss of one |
| State | **One** PostgreSQL and **one** Redis. If either goes down, the network stops |
| Trust | **One** coordinator signing key; leases, manifests and payments are issued by the operator |
| Discovery / transport | Peer-to-peer discovery of coordinators over a private libp2p DHT with signed records (`docs/p2p.md`); jobs still travel over HTTPS |

Moving towards real decentralisation needs (a) replicated state or a
consensus-backed ledger, (b) multiple independent signers or verifiable
results, (c) moving jobs onto peer-to-peer transport and (d) a way to check workers' output
without trusting them. Only (d) is started: spot checks re-run a sample of
deterministic jobs on a second, independent worker (`docs/verification.md`);
that still trusts the verifier and the coordinator.

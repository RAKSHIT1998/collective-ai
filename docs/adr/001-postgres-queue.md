# ADR-001: Postgres is the job queue and event log

**Status:** accepted

Jobs, leases, attempts, events and credits must change together. Keeping the
queue in Postgres (`SKIP LOCKED` claims, an advisory lock around assignment)
gives transactional assignment, fencing and settlement with one dependency,
and makes stream resumption a simple `seq > N` query. Redis is used only for
rate limits, nonce replay protection and wakeups. Revisit when sustained
dispatch exceeds a few hundred jobs/s; the `inference` package boundary allows
swapping the queue.

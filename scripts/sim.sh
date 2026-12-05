#!/usr/bin/env bash
# Fleet simulation with fault injection (dev only; never against production).
# Needs: coordinators on :8080 and :8081 sharing one DB/Redis, a server
# worker, and `make phone-runtime` on :8091. Coordinator B is killed during
# the run and restarted, to test failover. Then the database is audited.
source "$(dirname "$0")/lib.sh"
load_env
OUT="${SIM_OUT:-sim-results}"; mkdir -p "$OUT"
KILL_AT="${SIM_KILL_AT:-30}"; DOWN_FOR="${SIM_DOWN_FOR:-10}"
since="$(date -u +%FT%TZ)"
pid_on() { lsof -tiTCP:"$1" -sTCP:LISTEN | head -1; }

( cd apps/mobile && npx jest --forceExit --rootDir . --roots '<rootDir>/sim' --testRegex 'fleet\.sim\.ts$' 2>&1 ) > "$OUT/run.log" &
sim=$!
sleep "$KILL_AT"
b="$(pid_on 8081)"
[ -n "$b" ] && { kill -9 "$b"; warn "coordinator B (:8081, pid $b) killed at ${KILL_AT}s"; }
sleep "$DOWN_FOR"
HTTP_ADDR=:8081 nohup ./bin/coordinator serve >> "$OUT/coordB-restarted.log" 2>&1 &
ok "coordinator B restarted after ${DOWN_FOR}s"
wait "$sim"; rc=$?
grep -E '^\s*\[|Tests:' "$OUT/run.log" | sed 's/^ *//' | grep -v SIM_RESULT
grep -o 'SIM_RESULT .*' "$OUT/run.log" | sed 's/^SIM_RESULT //' > "$OUT/result.json"

echo "== database audit (jobs since $since)"
psql "$DATABASE_URL" -q -P pager=off <<SQL
\echo jobs by final status
SELECT status, count(*) FROM inference_jobs WHERE created_at >= '$since' GROUP BY 1 ORDER BY 1;
\echo attempts by worker kind and outcome
SELECT w.kind, w.name, a.status, count(*) FROM job_attempts a JOIN workers w ON w.id=a.worker_id
 JOIN inference_jobs j ON j.id=a.job_id WHERE j.created_at >= '$since' GROUP BY 1,2,3 ORDER BY 1,2,3;
\echo credits: per-job sum of charge+earn+platform_fee (must be 0 for every job)
SELECT count(*) AS jobs_settled, count(*) FILTER (WHERE s <> 0) AS jobs_not_zero_sum FROM (
 SELECT l.job_id, sum(l.amount) s FROM credit_ledger l JOIN inference_jobs j ON j.id=l.job_id
 WHERE j.created_at >= '$since' AND l.kind IN ('charge','earn','platform_fee') GROUP BY 1) x;
\echo open credit holds left behind
SELECT count(*) FROM credit_holds h JOIN inference_jobs j ON j.id=h.job_id WHERE j.created_at >= '$since' AND j.status IN ('COMPLETED','FAILED','CANCELLED','EXPIRED') AND h.status = 'held';
SQL
exit $rc

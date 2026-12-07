#!/bin/sh
# Starts the relay on $PORT and, when NEWSBOT_ENABLED is not "false", the
# news bots posting to it. With DATABASE_URL set (an outside Postgres, such
# as a free Neon database) the data survives restarts; without it, a local
# PostgreSQL (socket only, no TCP) holds it until the container stops.
set -eu
DATA=${DATA_DIR:-$HOME/data}
mkdir -p "$DATA"
if [ -z "${DATABASE_URL:-}" ]; then
PGBIN=$(ls -d /usr/lib/postgresql/*/bin | tail -1)
if [ ! -s "$DATA/pg/PG_VERSION" ]; then
  "$PGBIN/initdb" -D "$DATA/pg" -U collective --auth=trust --no-instructions >/dev/null
fi
# The data is lost on restart anyway, so durability settings are relaxed.
"$PGBIN/postgres" -D "$DATA/pg" -k "$DATA" -c listen_addresses='' -c shared_buffers=32MB \
  -c max_connections=40 -c fsync=off -c synchronous_commit=off -c full_page_writes=off >"$DATA/pg.log" 2>&1 &
for i in $(seq 1 60); do "$PGBIN/pg_isready" -h "$DATA" -U collective -q && break; sleep 0.5; done
"$PGBIN/psql" -h "$DATA" -U collective -d postgres -qtc "SELECT 1 FROM pg_database WHERE datname='relay'" | grep -q 1 \
  || "$PGBIN/createdb" -h "$DATA" -U collective relay
export DATABASE_URL="postgres:///relay?host=$DATA&user=collective&sslmode=disable"
fi
export HTTP_ADDR=":$PORT" P2P_KEY_FILE="$DATA/relay-p2p.key" P2P_LISTEN="${P2P_LISTEN:-/ip4/127.0.0.1/tcp/0}"
/usr/local/bin/relay serve &
RELAY=$!
if [ "${NEWSBOT_ENABLED:-true}" != "false" ]; then
  # newsbot also waits for the relay to answer (up to 2 minutes): with an
  # outside database the migrations take longer than this.
  sleep 8
  NEWSBOT_RELAYS="http://127.0.0.1:$PORT" NEWSBOT_DIR="$DATA/newsbot" /usr/local/bin/newsbot run &
fi
wait "$RELAY"

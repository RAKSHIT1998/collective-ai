# Peer-to-peer layer

`network/p2p` adds a libp2p layer so that nobody needs a fixed coordinator
URL, and so clients survive the loss of any single coordinator.

## How it works

- **Private DHT.** Coordinators run a libp2p host (TCP and QUIC, relay
  service, hole punching) on a Kademlia DHT with the protocol prefix
  `/collective`. It never joins the public IPFS DHT.
- **Advertising.** Each coordinator advertises itself under the rendezvous key
  `collective/coordinators/v1`.
- **Signed records.** Over the stream protocol
  `/collective/coordinator-record/1.0.0` a coordinator serves a record
  `{peer_id, url, region, key_id, issued_at, expires_at}` signed with the
  network key (`"collective-coordinator-record-v1\n"` + payload). The record
  expires after an hour and is re-signed every 30 minutes.
- **Verification.** A client accepts a record only if:
  - it is signed by the network key the client pinned at registration;
  - it hasn't expired;
  - the `peer_id` inside it is the peer that served it.

  A rogue node can join the DHT but can't add itself to the list, and a node
  can't present another coordinator's record as its own.

| Client | How it discovers | Failover |
|---|---|---|
| Go worker | Joins the DHT as a client from `COLLECTIVE_BOOTSTRAP_PEERS`, with a new p2p identity each run (not linkable to its worker key). Refreshes every minute | On a transport error or a 502/503 it tries the next coordinator, signing each try afresh (nonces are single-use network-wide) |
| Mobile app | libp2p doesn't run well in React Native, so it reads `GET /v1/network/coordinators` over HTTPS and verifies every record itself against the network key it pinned on first contact | On a network error or a 502/503 it moves to the next verified coordinator |

## Configuration

Coordinator:

```
PUBLIC_URL=https://coord-a.example.com        # what other nodes are told to use
P2P_LISTEN=/ip4/0.0.0.0/tcp/4001,/ip4/0.0.0.0/udp/4001/quic-v1
P2P_BOOTSTRAP=/dns4/coord-b.example.com/tcp/4001/p2p/12D3KooW...
P2P_KEY_FILE=/var/lib/collective/p2p.key      # node identity, created if missing (not the network signing key)
```

Worker:

```
COLLECTIVE_BOOTSTRAP_PEERS=/dns4/coord-a.example.com/tcp/4001/p2p/12D3KooW...,/dns4/coord-b...
```

The p2p layer is off when `P2P_LISTEN` is empty.

## Verified

- **Unit tests:** record signing, peer binding, expiry and the wrong key;
  the Go worker's failover with a fresh signature per try.
- **In-process network:** four real libp2p nodes. A worker that knows one
  bootstrap address discovers both honest coordinators and ignores a rogue
  node.
- **App:** verifies Go-signed records, ignores a forged one, refuses a
  changed network key, and fails over.
- **Live (2026-12-05):**
  1. Two coordinators found each other over the DHT, and each lists both.
  2. A worker configured only with coordinator A's URL discovered B.
  3. A was killed with SIGKILL. The worker failed over to B at once.
  4. A request submitted to B completed on that worker.

## What it does not do (yet)

- **One database and one Redis.** Coordinators still share them. Losing the
  database stops the network.
- **One signing key.** Records, leases and manifests are all signed with the
  single network key, held by the operator.
- **No peer-to-peer jobs.** Jobs and output still go over HTTPS between
  workers and coordinators, not over libp2p streams.
- **NAT traversal untested.** Relay and hole punching are enabled but weren't
  tested across real NATs; everything here ran on one host.
- **App discovery depends on a coordinator.** The app learns about other
  coordinators from whichever one it can reach. If it can reach none at
  first launch, it has nothing to start from.

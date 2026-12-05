# ADR-002: Outbound long-poll workers before peer-to-peer

**Status:** accepted

Contributors run behind NAT and home routers. Outbound HTTPS long-polling
(25 s) works everywhere, needs no port forwarding and keeps the attack
surface of contributor machines to zero listening ports. Signed requests,
signed leases and fencing make it safe without a persistent channel.
libp2p/QUIC with relays is deferred until direct worker-to-client streaming
or coordinator egress cost justifies it.

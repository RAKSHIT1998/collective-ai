-- Decentralised community: signed events relayed between coordinators.
-- Each coordinator keeps its own copy; content is authenticated by the
-- author's signature, not by the relay. Direct-message content is ciphertext.

-- A community key bound to an account on THIS coordinator (who may post here).
CREATE TABLE community_keys (
    pubkey     text PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX community_keys_user ON community_keys (user_id);

CREATE TABLE community_events (
    seq         bigserial UNIQUE,          -- local order, used as the sync cursor
    id          text PRIMARY KEY,          -- sha256 of the canonical event
    pubkey      text NOT NULL,
    kind        text NOT NULL CHECK (kind IN ('profile','post','dm','delete')),
    channel     text,
    recipient   text,
    reply_to    text,
    content     text NOT NULL,             -- '' once deleted by its author
    sig         text NOT NULL,
    created_at  bigint NOT NULL,           -- author's timestamp (unix seconds)
    received_at timestamptz NOT NULL DEFAULT now(),
    origin      text NOT NULL,             -- 'local' or the relay peer it came from
    deleted     boolean NOT NULL DEFAULT false
);
CREATE INDEX community_posts_by_channel ON community_events (channel, created_at DESC) WHERE kind = 'post';
CREATE INDEX community_dms_by_recipient ON community_events (recipient, seq) WHERE kind = 'dm';
CREATE INDEX community_by_author ON community_events (pubkey, kind, created_at DESC);
CREATE INDEX community_replies ON community_events (reply_to) WHERE reply_to IS NOT NULL;

-- Network-signed removals (moderation, deleted accounts). Kept so a removed
-- event can't come back through gossip or sync from a relay that missed it.
CREATE TABLE community_purges (
    seq         bigserial PRIMARY KEY,
    event_id    text,
    pubkey      text,
    reason      text NOT NULL,
    payload     text NOT NULL,
    signature   text NOT NULL UNIQUE,
    issued_at   timestamptz NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    CHECK (event_id IS NOT NULL OR pubkey IS NOT NULL)
);
CREATE INDEX community_purges_event ON community_purges (event_id) WHERE event_id IS NOT NULL;
CREATE INDEX community_purges_pubkey ON community_purges (pubkey) WHERE pubkey IS NOT NULL;

CREATE TABLE community_reports (
    id          bigserial PRIMARY KEY,
    event_id    text NOT NULL,
    reporter_id uuid REFERENCES users(id) ON DELETE SET NULL,
    reason      text NOT NULL,
    status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','removed','dismissed')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (event_id, reporter_id)
);

-- Social features on the community protocol: timelines, follows,
-- reactions, reposts, stories, encrypted groups, hashtags.

ALTER TABLE community_events DROP CONSTRAINT IF EXISTS community_events_kind_check;
ALTER TABLE community_events ADD CONSTRAINT community_events_kind_check
    CHECK (kind IN ('profile','post','dm','delete','follow','reaction','repost','story','gmsg'));

-- Who follows whom, from each author's latest follow event.
CREATE TABLE community_follows (
    follower  text NOT NULL,
    followee  text NOT NULL,
    PRIMARY KEY (follower, followee)
);
CREATE INDEX community_follows_followee ON community_follows (followee);

CREATE TABLE community_hashtags (
    tag        text NOT NULL,
    event_id   text NOT NULL REFERENCES community_events(id) ON DELETE CASCADE,
    created_at bigint NOT NULL,
    PRIMARY KEY (tag, event_id)
);
CREATE INDEX community_hashtags_recent ON community_hashtags (tag, created_at DESC);

CREATE INDEX community_feed ON community_events (pubkey, created_at DESC) WHERE kind IN ('post','repost');
CREATE INDEX community_group_msgs ON community_events (channel, seq) WHERE kind = 'gmsg';
CREATE INDEX community_stories ON community_events (created_at) WHERE kind = 'story';

-- Independent relays have no accounts: uploads are attributed to the
-- community key that signed the upload request, for per-key quotas.
ALTER TABLE community_blobs ADD COLUMN uploader_key text;
CREATE INDEX community_blobs_uploader_key ON community_blobs (uploader_key) WHERE uploader_key IS NOT NULL;

-- A relay operator's own removals (not signed, not shared with peers).
CREATE TABLE community_local_blocks (
    id         bigserial PRIMARY KEY,
    event_id   text,
    pubkey     text,
    reason     text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (event_id IS NOT NULL OR pubkey IS NOT NULL)
);
CREATE INDEX community_local_blocks_event ON community_local_blocks (event_id) WHERE event_id IS NOT NULL;
CREATE INDEX community_local_blocks_pubkey ON community_local_blocks (pubkey) WHERE pubkey IS NOT NULL;

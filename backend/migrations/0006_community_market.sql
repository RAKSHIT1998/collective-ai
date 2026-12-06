-- Market listings on the community protocol.

ALTER TABLE community_events DROP CONSTRAINT IF EXISTS community_events_kind_check;
ALTER TABLE community_events ADD CONSTRAINT community_events_kind_check
    CHECK (kind IN ('profile','post','dm','delete','follow','reaction','repost','story','gmsg','listing'));

CREATE INDEX IF NOT EXISTS community_events_listing_idx
    ON community_events (channel, created_at DESC) WHERE kind = 'listing' AND NOT deleted;

-- For the live activity numbers.
CREATE INDEX IF NOT EXISTS community_events_created_idx ON community_events (created_at DESC);

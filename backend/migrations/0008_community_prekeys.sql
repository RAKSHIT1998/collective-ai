-- Device prekeys for forward-secret direct messages (kind "prekey"; channel
-- is the device id). Senders fetch each device's newest live prekey.
ALTER TABLE community_events DROP CONSTRAINT IF EXISTS community_events_kind_check;
ALTER TABLE community_events ADD CONSTRAINT community_events_kind_check
    CHECK (kind IN ('profile','post','dm','delete','follow','reaction','repost','story','gmsg','listing','account','prekey'));
CREATE INDEX IF NOT EXISTS community_prekeys_by_author
    ON community_events (pubkey, channel, created_at DESC) WHERE kind = 'prekey' AND NOT deleted;

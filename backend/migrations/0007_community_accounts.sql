-- Username sign-ups on the community protocol: a signed `account` event
-- carries the person's keys, encrypted on their device. One live account
-- per username on each relay (first come, first served); an author's newer
-- account event replaces the older one.

ALTER TABLE community_events DROP CONSTRAINT IF EXISTS community_events_kind_check;
ALTER TABLE community_events ADD CONSTRAINT community_events_kind_check
    CHECK (kind IN ('profile','post','dm','delete','follow','reaction','repost','story','gmsg','listing','account'));

CREATE UNIQUE INDEX IF NOT EXISTS community_events_account_handle_idx
    ON community_events (channel) WHERE kind = 'account' AND NOT deleted;
CREATE INDEX IF NOT EXISTS community_events_account_pubkey_idx
    ON community_events (pubkey, created_at DESC) WHERE kind = 'account';

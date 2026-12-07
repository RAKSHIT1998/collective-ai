-- Points-only predictions on the community protocol: questions (predict),
-- stakes (bet) and the author's answer (resolve). Points are a game score.
ALTER TABLE community_events DROP CONSTRAINT IF EXISTS community_events_kind_check;
ALTER TABLE community_events ADD CONSTRAINT community_events_kind_check
    CHECK (kind IN ('profile','post','dm','delete','follow','reaction','repost','story','gmsg','listing','account','prekey','predict','bet','resolve'));
CREATE INDEX IF NOT EXISTS community_predictions_idx
    ON community_events (created_at, id) WHERE kind IN ('predict','bet','resolve') AND NOT deleted;

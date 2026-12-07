-- Trades against a prediction's market maker (kind "trade"): shares bought
-- and sold for points before the answer. Points only.
ALTER TABLE community_events DROP CONSTRAINT IF EXISTS community_events_kind_check;
ALTER TABLE community_events ADD CONSTRAINT community_events_kind_check
    CHECK (kind IN ('profile','post','dm','delete','follow','reaction','repost','story','gmsg','listing','account','prekey','predict','bet','resolve','trade'));
DROP INDEX IF EXISTS community_predictions_idx;
CREATE INDEX IF NOT EXISTS community_predictions_idx
    ON community_events (created_at, id) WHERE kind IN ('predict','bet','resolve','trade') AND NOT deleted;

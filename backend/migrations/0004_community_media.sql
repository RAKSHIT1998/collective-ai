-- Community images and encrypted key backups.

-- Content-addressed blobs (key = SHA-256 of the bytes, hex). Channel images
-- are plain JPEG; DM images are ciphertext whose key travels inside the
-- encrypted DM, so relays can't see them. A relay that lacks a blob fetches
-- it from a peer relay and checks the hash.
CREATE TABLE community_blobs (
    hash         text PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
    data         bytea NOT NULL,
    size         int NOT NULL,
    uploader     uuid REFERENCES users(id) ON DELETE CASCADE, -- NULL when fetched from a peer
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX community_blobs_uploader_idx ON community_blobs(uploader) WHERE uploader IS NOT NULL;

-- Blobs removed by deletion or moderation; never fetched again.
CREATE TABLE community_removed_blobs (
    hash        text PRIMARY KEY,
    removed_at  timestamptz NOT NULL DEFAULT now()
);

-- One passphrase-encrypted backup of a member's community keys. The relay
-- stores it opaquely and cannot decrypt it.
CREATE TABLE community_key_backups (
    user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    backup      text NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now()
);

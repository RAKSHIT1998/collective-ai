package community

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"regexp"
	"time"

	"github.com/collective-ai/collective/backend/internal/httpx"
	cp "github.com/collective-ai/collective/network/community"
	"github.com/jackc/pgx/v5"
)

const (
	// MaxBlobBytes caps one image (the app sends JPEGs of about 100–300 KB).
	MaxBlobBytes = 512 << 10
	// UserBlobQuota caps what one account can store on a relay.
	UserBlobQuota = 64 << 20
	// MaxBackupChars caps an encrypted key backup.
	MaxBackupChars = 4096
)

var (
	hashRe          = regexp.MustCompile(`^[0-9a-f]{64}$`)
	ErrBlobTooLarge = httpx.E(413, "blob_too_large", "images must be 512 KB or smaller")
	ErrQuota        = httpx.E(413, "storage_quota", "you have reached your community storage limit")
	ErrBlobMissing  = httpx.E(404, "blob_not_found", "this image is not available")
)

// BlobFetcher fetches a blob from peer relays (the Mesh implements it).
type BlobFetcher interface {
	FetchBlob(ctx context.Context, hash string) ([]byte, error)
}

// BlobHash is the content address of data.
func BlobHash(data []byte) string {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

// PutBlob stores an image (or DM image ciphertext) uploaded by a member who
// has linked a community key. Idempotent: the same bytes give the same hash.
func (s *Service) PutBlob(ctx context.Context, userID string, data []byte) (string, error) {
	if len(data) == 0 || len(data) > MaxBlobBytes {
		return "", ErrBlobTooLarge
	}
	keys, err := s.Keys(ctx, userID)
	if err != nil {
		return "", err
	}
	if len(keys) == 0 {
		return "", ErrNotBound
	}
	hash := BlobHash(data)
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var removed bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM community_removed_blobs WHERE hash=$1)`, hash).Scan(&removed); err != nil {
			return err
		}
		if removed {
			return ErrRemoved
		}
		var used int64
		if err := tx.QueryRow(ctx, `SELECT COALESCE(sum(size),0) FROM community_blobs WHERE uploader=$1::uuid`, userID).Scan(&used); err != nil {
			return err
		}
		if used+int64(len(data)) > UserBlobQuota {
			return ErrQuota
		}
		_, err := tx.Exec(ctx, `INSERT INTO community_blobs (hash, data, size, uploader) VALUES ($1,$2,$3,$4::uuid) ON CONFLICT (hash) DO NOTHING`,
			hash, data, len(data), userID)
		return err
	})
	return hash, err
}

// localBlob returns a stored blob, or nil.
func (s *Service) localBlob(ctx context.Context, hash string) ([]byte, error) {
	var data []byte
	err := s.DB.QueryRow(ctx, `SELECT data FROM community_blobs WHERE hash=$1`, hash).Scan(&data)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return data, err
}

// GetBlob returns a blob by hash, fetching it from peer relays (and keeping
// a copy) when this relay doesn't have it. Whatever a peer sends must hash
// to the requested value.
func (s *Service) GetBlob(ctx context.Context, hash string) ([]byte, error) {
	if !hashRe.MatchString(hash) {
		return nil, ErrBlobMissing
	}
	data, err := s.localBlob(ctx, hash)
	if err != nil || data != nil {
		return data, err
	}
	var removed bool
	if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM community_removed_blobs WHERE hash=$1)`, hash).Scan(&removed); err != nil {
		return nil, err
	}
	f, ok := s.Mesh.(BlobFetcher)
	if removed || !ok || s.Mesh == nil {
		return nil, ErrBlobMissing
	}
	fctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	data, err = f.FetchBlob(fctx, hash)
	if err != nil || data == nil || BlobHash(data) != hash || len(data) > MaxBlobBytes {
		return nil, ErrBlobMissing
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO community_blobs (hash, data, size) VALUES ($1,$2,$3) ON CONFLICT (hash) DO NOTHING`, hash, data, len(data)); err != nil {
		return nil, err
	}
	return data, nil
}

// removeBlobs deletes blobs and remembers them as removed, so neither an
// upload nor a peer fetch brings them back.
func removeBlobs(ctx context.Context, tx pgx.Tx, hashes []string) error {
	for _, h := range hashes {
		if _, err := tx.Exec(ctx, `DELETE FROM community_blobs WHERE hash=$1`, h); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO community_removed_blobs (hash) VALUES ($1) ON CONFLICT DO NOTHING`, h); err != nil {
			return err
		}
	}
	return nil
}

// removePostImages removes the images of the posts selected by where (a
// condition on community_events), before their text is wiped or deleted.
func removePostImages(ctx context.Context, tx pgx.Tx, where string, args ...any) error {
	rows, err := tx.Query(ctx, `SELECT kind, content FROM community_events WHERE kind IN ('post','story','listing') AND `+where, args...)
	if err != nil {
		return err
	}
	var hashes []string
	for rows.Next() {
		var k, c string
		if err := rows.Scan(&k, &c); err != nil {
			rows.Close()
			return err
		}
		hashes = append(hashes, cp.EventImages(k, c)...)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	return removeBlobs(ctx, tx, hashes)
}

// SaveBackup stores the member's passphrase-encrypted key backup, replacing
// any earlier one. The relay can't decrypt it.
func (s *Service) SaveBackup(ctx context.Context, userID, backup string) error {
	if backup == "" || len(backup) > MaxBackupChars {
		return httpx.Invalid("backup", "backup must be 1 to 4096 characters")
	}
	_, err := s.DB.Exec(ctx, `INSERT INTO community_key_backups (user_id, backup) VALUES ($1::uuid, $2)
		ON CONFLICT (user_id) DO UPDATE SET backup=EXCLUDED.backup, updated_at=now()`, userID, backup)
	return err
}

// Backup returns the member's key backup, or ErrNotFound.
func (s *Service) Backup(ctx context.Context, userID string) (string, time.Time, error) {
	var b string
	var at time.Time
	err := s.DB.QueryRow(ctx, `SELECT backup, updated_at FROM community_key_backups WHERE user_id=$1::uuid`, userID).Scan(&b, &at)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", at, httpx.ErrNotFound
	}
	return b, at, err
}

// DeleteBackup removes the member's key backup.
func (s *Service) DeleteBackup(ctx context.Context, userID string) error {
	_, err := s.DB.Exec(ctx, `DELETE FROM community_key_backups WHERE user_id=$1::uuid`, userID)
	return err
}

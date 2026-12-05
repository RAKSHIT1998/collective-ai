// Package ratelimit implements a Redis fixed-window limiter shared by every
// coordinator instance.
package ratelimit

import (
	"context"
	"fmt"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

type Limiter struct{ R *redis.Client }

// Result of a limit check.
type Result struct {
	Allowed   bool
	Limit     int
	Remaining int
	ResetIn   time.Duration
}

var script = redis.NewScript(`
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {c, redis.call('PTTL', KEYS[1])}`)

// Allow counts one event for key in the window and reports whether it fits.
// If Redis is unavailable the request is allowed (fail-open) and the error
// returned so the caller can log it; availability beats strict limiting here.
func (l *Limiter) Allow(ctx context.Context, key string, limit int, window time.Duration) (Result, error) {
	k := "rl:" + key + ":" + strconv.FormatInt(time.Now().UnixMilli()/window.Milliseconds(), 10)
	res, err := script.Run(ctx, l.R, []string{k}, window.Milliseconds()).Int64Slice()
	if err != nil {
		return Result{Allowed: true, Limit: limit, Remaining: limit}, fmt.Errorf("ratelimit: %w", err)
	}
	n := int(res[0])
	rem := limit - n
	if rem < 0 {
		rem = 0
	}
	return Result{Allowed: n <= limit, Limit: limit, Remaining: rem, ResetIn: time.Duration(res[1]) * time.Millisecond}, nil
}

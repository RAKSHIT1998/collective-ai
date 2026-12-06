// Package scheduler decides which worker runs a job.
//
// Selection is two-stage: hard eligibility filters (a worker that cannot
// satisfy a job's requirements is never chosen, whatever its score), then a
// weighted score over measured performance, reliability, load, freshness,
// region and worker tier.
package scheduler

import (
	"math"
	"sort"
	"time"
)

// Candidate is a worker as seen by the scheduler. Performance and
// reliability fields are coordinator-measured; hardware fields are worker
// claims used only for exclusion.
type Candidate struct {
	WorkerID       string
	Kind           string // gpu_server | mobile | desktop
	Region         string
	RAMFreeMB      int
	ModelResident  bool // the requested model is already loaded in the worker's runtime
	VRAMFreeMB     int
	HasGPU         bool
	ThermalState   string
	ActiveJobs     int
	MaxConcurrency int
	ObservedTPS    float64
	ObservedTTFTMS float64
	JobsCompleted  int64
	JobsFailed     int64
	LeasesExpired  int64
	HeartbeatAge   time.Duration
	// RecentJobs counts attempts assigned to this worker in the last few
	// minutes. It feeds the fairness term so work spreads across contributors.
	RecentJobs int
}

// Requirement is what a job needs.
type Requirement struct {
	RequiredRAMMB int
	Region        string
	Excluded      map[string]bool
	// MobileOnly restricts the network to phones (SCHEDULER_MOBILE_ONLY):
	// with no eligible phone the job waits in the queue instead of falling
	// back to a server.
	MobileOnly bool
}

// Weights tune the score within a tier. They sum to 1.
type Weights struct {
	Performance float64
	Reliability float64
	Load        float64
	Freshness   float64
	Region      float64
	Fairness    float64
}

// DefaultWeights favour reliability, then speed; the fairness term keeps a
// few fast workers from taking every job so every contributor earns.
var DefaultWeights = Weights{Performance: 0.25, Reliability: 0.30, Load: 0.15, Freshness: 0.05, Region: 0.10, Fairness: 0.15}

// RejectReason explains why a candidate was excluded (exposed to admins).
type RejectReason string

const (
	OK             RejectReason = ""
	RejExcluded    RejectReason = "previously_failed_this_job"
	RejThermal     RejectReason = "thermal_limit"
	RejCapacity    RejectReason = "at_capacity"
	RejMemory      RejectReason = "insufficient_memory"
	RejStale       RejectReason = "stale_heartbeat"
	RejUnreliable  RejectReason = "reliability_below_floor"
	RejNotMobile   RejectReason = "mobile_only_network"
	MinReliability              = 0.25
)

// Eligible applies hard constraints.
func Eligible(c Candidate, req Requirement, heartbeatTTL time.Duration) RejectReason {
	switch {
	case req.MobileOnly && c.Kind != "mobile":
		return RejNotMobile
	case req.Excluded[c.WorkerID]:
		return RejExcluded
	case c.HeartbeatAge > heartbeatTTL:
		return RejStale
	case c.ThermalState == "serious" || c.ThermalState == "critical":
		return RejThermal
	case c.MaxConcurrency <= 0 || c.ActiveJobs >= c.MaxConcurrency:
		return RejCapacity
	}
	mem := c.RAMFreeMB
	if c.HasGPU && c.VRAMFreeMB > mem {
		mem = c.VRAMFreeMB
	}
	if mem < req.RequiredRAMMB && !c.ModelResident {
		return RejMemory
	}
	if Reliability(c) < MinReliability {
		return RejUnreliable
	}
	return OK
}

// Reliability is a Laplace-smoothed success rate: new workers start at 0.5
// and must earn trust through completed jobs.
func Reliability(c Candidate) float64 {
	bad := c.JobsFailed + c.LeasesExpired
	return float64(c.JobsCompleted+1) / float64(c.JobsCompleted+bad+2)
}

// ExploreJobs is how many outcomes a worker needs before it is scored on
// its record alone. Until then it is scored optimistically (full speed,
// reliability of at least ExploreReliability), so a new contributor is
// actually tried instead of losing every comparison to workers that already
// have measurements. A failed trial costs little: the job is retried on
// another worker, and the eligibility floor still applies.
const (
	ExploreJobs        = 3
	ExploreReliability = 0.9
)

// Exploring reports whether c is still in its trial period.
func Exploring(c Candidate) bool {
	return c.JobsCompleted+c.JobsFailed+c.LeasesExpired < ExploreJobs
}

// Score computes the weighted score of an eligible candidate in [0, 1].
func Score(c Candidate, req Requirement, w Weights, heartbeatTTL time.Duration) float64 {
	// Throughput saturates: 60 tok/s and above scores fully.
	perf := 0.3
	if c.ObservedTPS > 0 {
		perf = math.Min(c.ObservedTPS/60.0, 1)
	}
	rel := Reliability(c)
	if Exploring(c) {
		perf = 1
		rel = math.Max(rel, ExploreReliability)
	}
	load := 1 - float64(c.ActiveJobs)/float64(c.MaxConcurrency)
	fresh := 1 - math.Min(float64(c.HeartbeatAge)/float64(heartbeatTTL), 1)
	region := 0.0
	if req.Region != "" && req.Region == c.Region {
		region = 1
	}
	// Fairness halves with every two recent jobs: 1, 0.67, 0.5, 0.4, …
	fair := 1 / (1 + float64(c.RecentJobs)/2)
	return w.Performance*perf + w.Reliability*rel + w.Load*load + w.Freshness*fresh + w.Region*region + w.Fairness*fair
}

// Tier orders worker classes. When the network prefers mobile contributors,
// every eligible phone outranks every GPU server: GPU servers are the
// fallback, used only when no suitable phone is available.
func Tier(c Candidate, preferMobile bool) int {
	if preferMobile && c.Kind == "mobile" {
		return 0
	}
	return 1
}

// Ranked is a scored candidate.
type Ranked struct {
	Candidate
	Tier  int
	Score float64
}

// Rank filters and orders candidates best-first: by tier, then score. Ties break on worker id so
// the result is deterministic.
func Rank(cands []Candidate, req Requirement, w Weights, preferMobile bool, ttl time.Duration) (ranked []Ranked, rejected map[string]RejectReason) {
	rejected = map[string]RejectReason{}
	for _, c := range cands {
		if r := Eligible(c, req, ttl); r != OK {
			rejected[c.WorkerID] = r
			continue
		}
		ranked = append(ranked, Ranked{c, Tier(c, preferMobile), Score(c, req, w, ttl)})
	}
	sort.Slice(ranked, func(i, j int) bool {
		if ranked[i].Tier != ranked[j].Tier {
			return ranked[i].Tier < ranked[j].Tier
		}
		if ranked[i].Score != ranked[j].Score {
			return ranked[i].Score > ranked[j].Score
		}
		return ranked[i].WorkerID < ranked[j].WorkerID
	})
	return ranked, rejected
}

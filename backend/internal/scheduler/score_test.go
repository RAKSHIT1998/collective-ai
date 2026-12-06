package scheduler

import (
	"testing"
	"time"
)

const ttl = 30 * time.Second

func base(id string) Candidate {
	return Candidate{WorkerID: id, Kind: "gpu_server", RAMFreeMB: 8000, ThermalState: "nominal", MaxConcurrency: 2,
		JobsCompleted: 10, HeartbeatAge: time.Second}
}

func TestNeverRoutesToIneligibleWorker(t *testing.T) {
	req := Requirement{RequiredRAMMB: 4000, Excluded: map[string]bool{"x": true}}
	cases := map[string]struct {
		mut  func(*Candidate)
		want RejectReason
	}{
		"low memory":       {func(c *Candidate) { c.RAMFreeMB = 1000 }, RejMemory},
		"hot":              {func(c *Candidate) { c.ThermalState = "serious" }, RejThermal},
		"critical":         {func(c *Candidate) { c.ThermalState = "critical" }, RejThermal},
		"full":             {func(c *Candidate) { c.ActiveJobs = 2 }, RejCapacity},
		"stale":            {func(c *Candidate) { c.HeartbeatAge = time.Minute }, RejStale},
		"excluded":         {func(c *Candidate) { c.WorkerID = "x" }, RejExcluded},
		"unreliable":       {func(c *Candidate) { c.JobsCompleted = 0; c.JobsFailed = 10 }, RejUnreliable},
		"vram satisfies":   {func(c *Candidate) { c.RAMFreeMB = 100; c.HasGPU = true; c.VRAMFreeMB = 6000 }, OK},
		"resident model":   {func(c *Candidate) { c.RAMFreeMB = 0; c.ModelResident = true }, OK},
		"resident but hot": {func(c *Candidate) { c.RAMFreeMB = 0; c.ModelResident = true; c.ThermalState = "serious" }, RejThermal},
	}
	for name, tc := range cases {
		c := base("w")
		tc.mut(&c)
		if got := Eligible(c, req, ttl); got != tc.want {
			t.Errorf("%s: got %q want %q", name, got, tc.want)
		}
	}
	// A very fast but ineligible worker must still be excluded from ranking.
	fast := base("fast")
	fast.ObservedTPS = 500
	fast.RAMFreeMB = 100
	ranked, rej := Rank([]Candidate{fast, base("ok")}, req, DefaultWeights, false, ttl)
	if len(ranked) != 1 || ranked[0].WorkerID != "ok" || rej["fast"] != RejMemory {
		t.Fatalf("ineligible worker ranked: %+v %+v", ranked, rej)
	}
}

func TestPrefersFasterReliableIdleWorker(t *testing.T) {
	slow, fast, busy, flaky := base("slow"), base("fast"), base("busy"), base("flaky")
	slow.ObservedTPS, fast.ObservedTPS, busy.ObservedTPS, flaky.ObservedTPS = 10, 50, 50, 50
	busy.ActiveJobs = 1
	flaky.JobsFailed = 8
	ranked, _ := Rank([]Candidate{slow, busy, flaky, fast}, Requirement{RequiredRAMMB: 500}, DefaultWeights, false, ttl)
	if ranked[0].WorkerID != "fast" {
		t.Fatalf("expected fast first, got %v", ranked)
	}
}

func TestMobilePreferenceAndGPUFallback(t *testing.T) {
	gpu, phone := base("gpu"), base("phone")
	gpu.ObservedTPS = 60
	phone.Kind, phone.ObservedTPS = "mobile", 15
	ranked, _ := Rank([]Candidate{gpu, phone}, Requirement{RequiredRAMMB: 500}, DefaultWeights, true, ttl)
	if ranked[0].WorkerID != "phone" {
		t.Fatalf("preferMobile should pick phone, got %s", ranked[0].WorkerID)
	}
	// Phone too hot → GPU fallback.
	phone.ThermalState = "serious"
	ranked, _ = Rank([]Candidate{gpu, phone}, Requirement{RequiredRAMMB: 500}, DefaultWeights, true, ttl)
	if len(ranked) != 1 || ranked[0].WorkerID != "gpu" {
		t.Fatalf("expected GPU fallback, got %v", ranked)
	}
}

func TestRegionAndDeterminism(t *testing.T) {
	a, b := base("a"), base("b")
	b.Region = "eu"
	ranked, _ := Rank([]Candidate{a, b}, Requirement{Region: "eu"}, DefaultWeights, false, ttl)
	if ranked[0].WorkerID != "b" {
		t.Fatal("region match should win")
	}
	ranked, _ = Rank([]Candidate{base("z"), base("a")}, Requirement{}, DefaultWeights, false, ttl)
	if ranked[0].WorkerID != "a" {
		t.Fatal("ties must break deterministically by id")
	}
}

func TestReliabilitySmoothing(t *testing.T) {
	if r := Reliability(Candidate{}); r != 0.5 {
		t.Fatalf("new worker reliability = %v", r)
	}
}

// On a phones-only network a server is never chosen, and a faster GPU phone
// (higher measured throughput) outranks a CPU-bound one.
func TestMobileOnlyNetworkAndMeasuredGPUSpeed(t *testing.T) {
	server := base("server")
	server.ObservedTPS = 200
	gpuPhone := base("phone-gpu")
	gpuPhone.Kind, gpuPhone.MaxConcurrency, gpuPhone.RAMFreeMB, gpuPhone.ModelResident, gpuPhone.ObservedTPS = "mobile", 1, 0, true, 40
	cpuPhone := gpuPhone
	cpuPhone.WorkerID, cpuPhone.ObservedTPS = "phone-cpu", 12
	req := Requirement{RequiredRAMMB: 900, MobileOnly: true}
	ranked, rejected := Rank([]Candidate{server, cpuPhone, gpuPhone}, req, DefaultWeights, true, ttl)
	if rejected["server"] != RejNotMobile {
		t.Fatalf("server not excluded on a mobile-only network: %v", rejected)
	}
	if len(ranked) != 2 || ranked[0].WorkerID != "phone-gpu" {
		t.Fatalf("got %+v, want the GPU phone first", ranked)
	}
	if ranked, _ := Rank([]Candidate{server}, req, DefaultWeights, true, ttl); len(ranked) != 0 {
		t.Fatal("job must wait for a phone, not fall back to a server")
	}
}

// Equally good workers share the work: the one that just served several
// jobs yields to an idle peer. A much faster, reliable worker still wins.
func TestFairnessSpreadsWork(t *testing.T) {
	busy, idle := base("busy"), base("idle")
	busy.ObservedTPS, idle.ObservedTPS = 40, 40
	busy.RecentJobs = 6
	ranked, _ := Rank([]Candidate{busy, idle}, Requirement{RequiredRAMMB: 100}, DefaultWeights, true, ttl)
	if ranked[0].WorkerID != "idle" {
		t.Fatalf("got %s first, want the idle worker", ranked[0].WorkerID)
	}
	slow := base("slow")
	slow.ObservedTPS, slow.JobsCompleted, slow.JobsFailed = 3, 1, 3
	fast := base("fast")
	fast.ObservedTPS, fast.JobsCompleted, fast.RecentJobs = 60, 200, 4
	ranked, _ = Rank([]Candidate{slow, fast}, Requirement{RequiredRAMMB: 100}, DefaultWeights, true, ttl)
	if ranked[0].WorkerID != "fast" {
		t.Fatal("fairness overrode a far better worker")
	}
}

// A new worker must actually get tried: without a trial period it never has
// a speed measurement, so it loses every comparison and never earns.
// (Seen in the fleet simulation: an always-eligible phone got 0 of 30 jobs.)
func TestNewWorkerGetsTried(t *testing.T) {
	veteran, newcomer := base("veteran"), base("newcomer")
	veteran.ObservedTPS, veteran.JobsCompleted, veteran.RecentJobs = 66, 10, 2
	newcomer.JobsCompleted = 0
	ranked, _ := Rank([]Candidate{veteran, newcomer}, Requirement{RequiredRAMMB: 100}, DefaultWeights, true, ttl)
	if ranked[0].WorkerID != "newcomer" {
		t.Fatalf("got %s first, want the untried worker", ranked[0].WorkerID)
	}
	// After its trial it is judged on its record: a slow newcomer loses.
	newcomer.ObservedTPS, newcomer.JobsCompleted = 5, ExploreJobs
	ranked, _ = Rank([]Candidate{veteran, newcomer}, Requirement{RequiredRAMMB: 100}, DefaultWeights, true, ttl)
	if ranked[0].WorkerID != "veteran" {
		t.Fatal("trial optimism outlived the trial")
	}
}

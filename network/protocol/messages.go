package protocol

import "time"

// ChatMessage is one turn in a chat request.
type ChatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// GenerationParams are the sampling parameters forwarded to the runtime.
type GenerationParams struct {
	MaxTokens   int      `json:"max_tokens"`
	Temperature *float64 `json:"temperature,omitempty"`
	TopP        *float64 `json:"top_p,omitempty"`
	Stop        []string `json:"stop,omitempty"`
	Seed        *int64   `json:"seed,omitempty"`
}

// Assignment is what a worker receives when the scheduler assigns it a job.
type Assignment struct {
	Lease    SignedLease      `json:"lease"`
	Messages []ChatMessage    `json:"messages"`
	Params   GenerationParams `json:"params"`
}

// WorkerHardware is self-reported by a worker. The coordinator treats it as an
// untrusted claim used only to rule workers out, never to pay them.
type WorkerHardware struct {
	CPUModel     string   `json:"cpu_model"`
	CPUCores     int      `json:"cpu_cores"`
	RAMTotalMB   int      `json:"ram_total_mb"`
	RAMFreeMB    int      `json:"ram_free_mb"`
	GPUs         []GPU    `json:"gpus"`
	OS           string   `json:"os"`
	Arch         string   `json:"arch"`
	Runtime      string   `json:"runtime"`
	RuntimeBuild string   `json:"runtime_build"`
	Accelerators []string `json:"accelerators"`
	// LoadedModels lists models currently resident in the runtime. A worker
	// that cannot measure free memory (phones) proves capacity this way: the
	// model already loaded, so running it needs no further allocation.
	LoadedModels []string `json:"loaded_models,omitempty"`
}

// GPU describes one detected GPU.
type GPU struct {
	Name         string `json:"name"`
	VRAMTotalMB  int    `json:"vram_total_mb"`
	VRAMFreeMB   int    `json:"vram_free_mb"`
	UtilPct      int    `json:"util_pct"`
	TemperatureC int    `json:"temperature_c"`
	Driver       string `json:"driver"`
}

// RegisterRequest enrolls a worker.
type RegisterRequest struct {
	EnrollmentToken string         `json:"enrollment_token"`
	PublicKey       string         `json:"public_key"`
	Proof           string         `json:"proof"`
	Name            string         `json:"name"`
	Kind            string         `json:"kind"`
	Region          string         `json:"region"`
	MaxConcurrency  int            `json:"max_concurrency"`
	Hardware        WorkerHardware `json:"hardware"`
}

// RegisterResponse returns the worker id and the coordinator key to pin.
type RegisterResponse struct {
	WorkerID             string `json:"worker_id"`
	CoordinatorPublicKey string `json:"coordinator_public_key"`
	Status               string `json:"status"`
}

// Heartbeat reports liveness, current telemetry and installed models.
type Heartbeat struct {
	Hardware     WorkerHardware   `json:"hardware"`
	Models       []InstalledModel `json:"models"`
	ActiveJobs   int              `json:"active_jobs"`
	ThermalState string           `json:"thermal_state"` // nominal|fair|serious|critical|unknown
	Accepting    bool             `json:"accepting"`
}

// InstalledModel is a model the worker reports as installed and hash-verified.
type InstalledModel struct {
	Slug   string `json:"slug"`
	SHA256 string `json:"sha256"`
}

// JobEventBatch carries streamed output for a job attempt.
type JobEventBatch struct {
	FencingToken int64  `json:"fencing_token"`
	Delta        string `json:"delta"`
	Tokens       int    `json:"tokens"`
	// Offset is the UTF-8 byte length of the output already sent in this
	// attempt. Optional; when present the coordinator treats a resent batch
	// as a no-op, so workers can retry after a lost response.
	Offset *int64 `json:"offset,omitempty"`
}

// JobCompletion finalizes a job attempt. Token counts are the worker's
// claim; the coordinator bounds and cross-checks them.
type JobCompletion struct {
	FencingToken     int64  `json:"fencing_token"`
	FinishReason     string `json:"finish_reason"`
	PromptTokens     int    `json:"prompt_tokens"`
	CompletionTokens int    `json:"completion_tokens"`
	RuntimeMS        int64  `json:"runtime_ms"`
}

// JobFailure reports a failed attempt.
type JobFailure struct {
	FencingToken int64  `json:"fencing_token"`
	Reason       string `json:"reason"`
	Retryable    bool   `json:"retryable"`
}

// LeaseAck accepts or rejects an assignment.
type LeaseAck struct {
	FencingToken int64  `json:"fencing_token"`
	Reason       string `json:"reason,omitempty"`
}

// NetworkInfo is served publicly so clients can pin the coordinator key.
type NetworkInfo struct {
	CoordinatorPublicKey string    `json:"coordinator_public_key"`
	KeyID                string    `json:"key_id"`
	ProtocolVersion      string    `json:"protocol_version"`
	ServerTime           time.Time `json:"server_time"`
}

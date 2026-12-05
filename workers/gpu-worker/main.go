// Command gpu-worker contributes inference capacity to the Collective AI
// network. It connects outbound to the coordinator only; it never listens on
// a public interface.
//
//	gpu-worker register   enrol with a one-time token (COLLECTIVE_ENROLLMENT_TOKEN)
//	gpu-worker run        serve jobs (registers first if needed)
//	gpu-worker status     print identity, hardware and coordinator reachability
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/collective-ai/collective/network/protocol"
)

const version = "0.1.0"

type settings struct {
	Coordinator, DataDir, Name, Region, Token, LlamaBin string
	Models, Bootstrap                                   []string
	MaxJobs, CtxSize, GPULayers, Threads                int
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func envInt(k string, d int) int {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return d
}

func load() settings {
	host, _ := os.Hostname()
	s := settings{
		Coordinator: strings.TrimRight(envOr("COLLECTIVE_COORDINATOR_URL", "http://localhost:8080"), "/"),
		Bootstrap:   splitList(os.Getenv("COLLECTIVE_BOOTSTRAP_PEERS")),
		DataDir:     envOr("COLLECTIVE_WORKER_DATA", ".worker-data"),
		Name:        envOr("COLLECTIVE_WORKER_NAME", host),
		Region:      os.Getenv("COLLECTIVE_WORKER_REGION"),
		Token:       os.Getenv("COLLECTIVE_ENROLLMENT_TOKEN"),
		LlamaBin:    envOr("LLAMA_SERVER_BIN", "llama-server"),
		MaxJobs:     envInt("COLLECTIVE_MAX_CONCURRENCY", 1),
		CtxSize:     envInt("LLAMA_CTX_SIZE", 4096),
		GPULayers:   envInt("LLAMA_GPU_LAYERS", 999),
		Threads:     envInt("LLAMA_THREADS", 0),
	}
	for _, m := range strings.Split(envOr("COLLECTIVE_MODELS", "qwen2.5-0.5b-instruct-q4_k_m"), ",") {
		if m = strings.TrimSpace(m); m != "" {
			s.Models = append(s.Models, m)
		}
	}
	return s
}

type state struct {
	WorkerID             string `json:"worker_id"`
	CoordinatorPublicKey string `json:"coordinator_public_key"`
	Coordinator          string `json:"coordinator"`
}

// loadKey reads or creates the worker's private key (0600). It never leaves
// this machine.
func loadKey(dir string) (ed25519.PrivateKey, error) {
	path := filepath.Join(dir, "worker.key")
	if b, err := os.ReadFile(path); err == nil {
		seed, err := protocol.FromB64(strings.TrimSpace(string(b)))
		if err != nil || len(seed) != ed25519.SeedSize {
			return nil, errors.New("worker.key is corrupt")
		}
		return ed25519.NewKeyFromSeed(seed), nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, []byte(protocol.B64(priv.Seed())), 0o600); err != nil {
		return nil, err
	}
	return priv, nil
}

func readState(dir string) (*state, error) {
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		return nil, err
	}
	var st state
	return &st, json.Unmarshal(b, &st)
}

func register(ctx context.Context, s settings, key ed25519.PrivateKey) (*state, error) {
	if s.Token == "" {
		return nil, errors.New("not registered: set COLLECTIVE_ENROLLMENT_TOKEN (create one in the contributor dashboard)")
	}
	pub := key.Public().(ed25519.PublicKey)
	c := &Client{Base: s.Coordinator, HTTP: &http.Client{Timeout: 30 * time.Second}}
	resp, err := c.Register(ctx, protocol.RegisterRequest{
		EnrollmentToken: s.Token, PublicKey: protocol.B64(pub),
		Proof: protocol.B64(ed25519.Sign(key, protocol.RegistrationProof(s.Token, pub))),
		Name:  s.Name, Kind: "gpu_server", Region: s.Region, MaxConcurrency: s.MaxJobs,
		Hardware: DetectHardware(ctx, RuntimeBuild(s.LlamaBin)),
	})
	if err != nil {
		return nil, err
	}
	st := &state{WorkerID: resp.WorkerID, CoordinatorPublicKey: resp.CoordinatorPublicKey, Coordinator: s.Coordinator}
	b, _ := json.MarshalIndent(st, "", "  ")
	if err := os.WriteFile(filepath.Join(s.DataDir, "state.json"), b, 0o600); err != nil {
		return nil, err
	}
	slog.Info("registered", "worker_id", st.WorkerID)
	return st, nil
}

func main() {
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, nil)))
	cmd := "run"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := runCmd(ctx, cmd); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func runCmd(ctx context.Context, cmd string) error {
	s := load()
	key, err := loadKey(s.DataDir)
	if err != nil {
		return err
	}
	st, err := readState(s.DataDir)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if st != nil && st.Coordinator != s.Coordinator {
		return fmt.Errorf("this worker is registered with %s, not %s; use a separate COLLECTIVE_WORKER_DATA directory", st.Coordinator, s.Coordinator)
	}
	switch cmd {
	case "register":
		if st != nil {
			fmt.Println("already registered as", st.WorkerID)
			return nil
		}
		_, err := register(ctx, s, key)
		return err
	case "status":
		return status(ctx, s, st, key)
	case "run":
	default:
		return fmt.Errorf("unknown command %q (register|run|status)", cmd)
	}
	if st == nil {
		if st, err = register(ctx, s, key); err != nil {
			return err
		}
	}
	pinned, err := protocol.ParsePublicKey(st.CoordinatorPublicKey)
	if err != nil {
		return err
	}
	c := &Client{Base: s.Coordinator, HTTP: &http.Client{Timeout: 60 * time.Second}, WorkerID: st.WorkerID, Key: key}
	// Peer-to-peer discovery: find other coordinators of this network so the
	// worker keeps working if the configured one goes away.
	if len(s.Bootstrap) > 0 {
		stopP2P, err := startDiscovery(ctx, s.Bootstrap, pinned, c)
		if err != nil {
			return fmt.Errorf("p2p: %w", err)
		}
		defer stopP2P()
	}
	// Refuse to work for a coordinator whose key changed since enrolment.
	var info protocol.NetworkInfo
	if err := c.Get(ctx, "/v1/network/info", &info); err != nil {
		return fmt.Errorf("coordinator unreachable: %w", err)
	}
	if info.CoordinatorPublicKey != st.CoordinatorPublicKey {
		return errors.New("coordinator signing key does not match the pinned key; refusing to connect")
	}
	build := RuntimeBuild(s.LlamaBin)
	agent := &Agent{C: c, Pinned: pinned, Runtimes: map[string]*Runtime{}, MaxJobs: max(1, s.MaxJobs), BuildString: build}
	defer func() {
		for _, rt := range agent.Runtimes {
			rt.Stop()
		}
	}()
	for _, slug := range s.Models {
		m, err := EnsureModel(ctx, c, pinned, filepath.Join(s.DataDir, "models"), slug)
		if err != nil {
			return err
		}
		rt := &Runtime{Model: m, Bin: s.LlamaBin, Parallel: agent.MaxJobs, CtxSize: s.CtxSize, GPULayer: s.GPULayers, Threads: s.Threads}
		if err := rt.Start(ctx); err != nil {
			return err
		}
		agent.Runtimes[slug] = rt
	}
	agent.accepting.Store(true)
	slog.Info("worker online", "worker_id", st.WorkerID, "models", s.Models, "max_concurrency", agent.MaxJobs, "runtime", build)

	hbCtx, hbCancel := context.WithCancel(context.Background())
	defer hbCancel()
	go agent.RunHeartbeats(hbCtx, 10*time.Second)
	agent.RunAssignments(ctx)

	slog.Info("shutting down: draining running jobs")
	agent.Drain(context.Background(), 90*time.Second)
	return nil
}

func status(ctx context.Context, s settings, st *state, key ed25519.PrivateKey) error {
	hw := DetectHardware(ctx, RuntimeBuild(s.LlamaBin))
	out := map[string]any{"version": version, "coordinator": s.Coordinator, "public_key": protocol.B64(key.Public().(ed25519.PublicKey)),
		"registered": st != nil, "hardware": hw, "thermal_state": ThermalState(hw), "configured_models": s.Models}
	if st != nil {
		out["worker_id"] = st.WorkerID
		c := &Client{Base: s.Coordinator, HTTP: &http.Client{Timeout: 10 * time.Second}}
		var info protocol.NetworkInfo
		if err := c.Get(ctx, "/v1/network/info", &info); err != nil {
			out["coordinator_reachable"] = false
			out["coordinator_error"] = err.Error()
		} else {
			out["coordinator_reachable"] = true
			out["coordinator_key_matches_pinned"] = info.CoordinatorPublicKey == st.CoordinatorPublicKey
		}
	}
	b, _ := json.MarshalIndent(out, "", "  ")
	fmt.Println(string(b))
	return nil
}

func splitList(v string) []string {
	var out []string
	for _, p := range strings.Split(v, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

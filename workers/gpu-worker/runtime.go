package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/collective-ai/collective/network/protocol"
)

// Runtime supervises one llama-server process serving one model. It binds to
// 127.0.0.1 only: nothing on the contributor's machine is exposed.
type Runtime struct {
	Model    *InstalledModel
	Bin      string
	Port     int
	Parallel int
	CtxSize  int
	GPULayer int
	Threads  int
	cmd      *exec.Cmd
	base     string
	http     *http.Client
}

func freePort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}

// Start launches llama-server and waits for it to become healthy.
func (r *Runtime) Start(ctx context.Context) error {
	if r.Port == 0 {
		p, err := freePort()
		if err != nil {
			return err
		}
		r.Port = p
	}
	args := []string{"-m", r.Model.Path, "--host", "127.0.0.1", "--port", strconv.Itoa(r.Port),
		"-c", strconv.Itoa(r.CtxSize * r.Parallel), "--parallel", strconv.Itoa(r.Parallel),
		"-ngl", strconv.Itoa(r.GPULayer), "--no-webui", "--log-disable"}
	if r.Threads > 0 {
		args = append(args, "-t", strconv.Itoa(r.Threads))
	}
	r.cmd = exec.Command(r.Bin, args...)
	r.cmd.Stdout, r.cmd.Stderr = io.Discard, os.Stderr
	r.cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := r.cmd.Start(); err != nil {
		return fmt.Errorf("start llama-server: %w", err)
	}
	r.base = "http://127.0.0.1:" + strconv.Itoa(r.Port)
	r.http = &http.Client{}
	deadline := time.Now().Add(3 * time.Minute)
	for time.Now().Before(deadline) {
		if r.cmd.ProcessState != nil {
			return errors.New("llama-server exited during startup")
		}
		resp, err := r.http.Get(r.base + "/health")
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == 200 {
				slog.Info("runtime ready", "model", r.Model.Manifest.Slug, "port", r.Port)
				return nil
			}
		}
		select {
		case <-ctx.Done():
			r.Stop()
			return ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
	r.Stop()
	return errors.New("llama-server did not become healthy in time")
}

// Healthy probes the runtime.
func (r *Runtime) Healthy() bool {
	resp, err := r.http.Get(r.base + "/health")
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == 200
}

// Stop terminates the runtime gracefully, then forcefully.
func (r *Runtime) Stop() {
	if r.cmd == nil || r.cmd.Process == nil {
		return
	}
	_ = syscall.Kill(-r.cmd.Process.Pid, syscall.SIGTERM)
	done := make(chan struct{})
	go func() { _ = r.cmd.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		_ = syscall.Kill(-r.cmd.Process.Pid, syscall.SIGKILL)
		<-done
	}
}

// GenResult summarises a generation.
type GenResult struct {
	FinishReason     string
	PromptTokens     int
	CompletionTokens int
}

// Generate streams a chat completion from the local runtime, calling onDelta
// for each text fragment. Cancelling ctx aborts generation (llama-server
// stops the slot when the connection closes).
func (r *Runtime) Generate(ctx context.Context, msgs []protocol.ChatMessage, p protocol.GenerationParams, onDelta func(string)) (*GenResult, error) {
	body := map[string]any{"messages": msgs, "max_tokens": p.MaxTokens, "stream": true,
		"stream_options": map[string]any{"include_usage": true}, "cache_prompt": true}
	if p.Temperature != nil {
		body["temperature"] = *p.Temperature
	}
	if p.TopP != nil {
		body["top_p"] = *p.TopP
	}
	if len(p.Stop) > 0 {
		body["stop"] = p.Stop
	}
	if p.Seed != nil {
		body["seed"] = *p.Seed
	}
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.base+"/v1/chat/completions", bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := r.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return nil, fmt.Errorf("runtime HTTP %d: %s", resp.StatusCode, msg)
	}
	res := &GenResult{FinishReason: "stop"}
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		line := sc.Text()
		data, ok := strings.CutPrefix(line, "data: ")
		if !ok {
			continue
		}
		if data == "[DONE]" {
			break
		}
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content *string `json:"content"`
				} `json:"delta"`
				FinishReason *string `json:"finish_reason"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens     int `json:"prompt_tokens"`
				CompletionTokens int `json:"completion_tokens"`
			} `json:"usage"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			return nil, fmt.Errorf("runtime stream: %w", err)
		}
		for _, c := range chunk.Choices {
			if c.Delta.Content != nil && *c.Delta.Content != "" {
				onDelta(*c.Delta.Content)
			}
			if c.FinishReason != nil && *c.FinishReason != "" {
				res.FinishReason = *c.FinishReason
			}
		}
		if chunk.Usage != nil {
			res.PromptTokens, res.CompletionTokens = chunk.Usage.PromptTokens, chunk.Usage.CompletionTokens
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if res.FinishReason != "length" {
		res.FinishReason = "stop"
	}
	return res, nil
}

// RuntimeBuild returns the llama.cpp build string.
func RuntimeBuild(bin string) string {
	out, err := exec.Command(bin, "--version").CombinedOutput()
	if err != nil {
		return "unknown"
	}
	for _, l := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(l, "version:") {
			return strings.TrimSpace(strings.TrimPrefix(l, "version:"))
		}
	}
	return "unknown"
}

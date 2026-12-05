package main

import (
	"bufio"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/collective-ai/collective/network/protocol"
)

// DetectHardware reads real system telemetry. Nothing is estimated or
// invented: fields that can't be read are left zero.
func DetectHardware(ctx context.Context, runtimeBuild string) protocol.WorkerHardware {
	hw := protocol.WorkerHardware{OS: runtime.GOOS, Arch: runtime.GOARCH, CPUCores: runtime.NumCPU(),
		Runtime: "llama.cpp", RuntimeBuild: runtimeBuild}
	if f, err := os.Open("/proc/cpuinfo"); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			if k, v, ok := strings.Cut(sc.Text(), ":"); ok && strings.TrimSpace(k) == "model name" {
				hw.CPUModel = strings.TrimSpace(v)
				break
			}
		}
		f.Close()
	}
	if f, err := os.Open("/proc/meminfo"); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			fields := strings.Fields(sc.Text())
			if len(fields) < 2 {
				continue
			}
			kb, _ := strconv.Atoi(fields[1])
			switch fields[0] {
			case "MemTotal:":
				hw.RAMTotalMB = kb / 1024
			case "MemAvailable:":
				hw.RAMFreeMB = kb / 1024
			}
		}
		f.Close()
	}
	// Respect a cgroup memory limit (Docker --memory) if lower than host RAM.
	if b, err := os.ReadFile("/sys/fs/cgroup/memory.max"); err == nil {
		if lim, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64); err == nil {
			limMB := int(lim / (1 << 20))
			if limMB < hw.RAMTotalMB {
				used := 0
				if c, err := os.ReadFile("/sys/fs/cgroup/memory.current"); err == nil {
					u, _ := strconv.ParseInt(strings.TrimSpace(string(c)), 10, 64)
					used = int(u / (1 << 20))
				}
				hw.RAMTotalMB = limMB
				hw.RAMFreeMB = min(hw.RAMFreeMB, limMB-used)
			}
		}
	}
	hw.GPUs = detectNvidia(ctx)
	if len(hw.GPUs) > 0 {
		hw.Accelerators = append(hw.Accelerators, "cuda")
	}
	return hw
}

func detectNvidia(ctx context.Context) []protocol.GPU {
	if _, err := exec.LookPath("nvidia-smi"); err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "nvidia-smi", "--query-gpu=name,memory.total,memory.free,utilization.gpu,temperature.gpu,driver_version",
		"--format=csv,noheader,nounits").Output()
	if err != nil {
		return nil
	}
	var gpus []protocol.GPU
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		f := strings.Split(line, ",")
		if len(f) < 6 {
			continue
		}
		atoi := func(s string) int { n, _ := strconv.Atoi(strings.TrimSpace(s)); return n }
		gpus = append(gpus, protocol.GPU{Name: strings.TrimSpace(f[0]), VRAMTotalMB: atoi(f[1]), VRAMFreeMB: atoi(f[2]),
			UtilPct: atoi(f[3]), TemperatureC: atoi(f[4]), Driver: strings.TrimSpace(f[5])})
	}
	return gpus
}

// ThermalState maps the hottest measured sensor to a coarse state. If no
// sensor is readable the state is "unknown" (never assumed nominal).
func ThermalState(hw protocol.WorkerHardware) string {
	maxC := 0
	for _, g := range hw.GPUs {
		maxC = max(maxC, g.TemperatureC)
	}
	zones, _ := filepath.Glob("/sys/class/thermal/thermal_zone*/temp")
	for _, z := range zones {
		if b, err := os.ReadFile(z); err == nil {
			if m, err := strconv.Atoi(strings.TrimSpace(string(b))); err == nil && m > 0 {
				maxC = max(maxC, m/1000)
			}
		}
	}
	switch {
	case maxC == 0:
		return "unknown"
	case maxC >= 92:
		return "critical"
	case maxC >= 85:
		return "serious"
	case maxC >= 75:
		return "fair"
	default:
		return "nominal"
	}
}

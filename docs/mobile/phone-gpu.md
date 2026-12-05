# Phones as GPU workers (Phase 1)

Phase 1 of the network runs on contributors' phones, using the phone's GPU
where it can. This page says what is accelerated, how it's reported, and what
has and hasn't been verified.

## Which phones and models use the GPU

The app runs models with llama.rn (llama.cpp). It loads every layer onto the
GPU (`n_gpu_layers: 99`).

| Platform | GPU path | Quantizations accelerated | Notes |
|---|---|---|---|
| iPhone | Metal | All in the catalogue | Needs an Apple7 GPU or newer (A14 and later). Not available in the iOS simulator |
| Android, Qualcomm Adreno 700+ | OpenCL | **Q4_0 and Q6_K only** | Other quantizations (Q4_K_M) run mostly on the CPU. Needs a CPU with dotprod + i8mm (Snapdragon 8 Gen 1 or newer), because llama.rn ships its OpenCL build only in that library variant |
| Android, other GPUs (Mali, Xclipse, …) | None | — | CPU only |
| Android, Hexagon NPU | Experimental in llama.rn | — | Not enabled by the app yet |

The catalogue therefore has Q4_0 builds marked "(GPU)":

| Model | Size | SHA-256 |
|---|---|---|
| `qwen2.5-0.5b-instruct-q4_0` | 428,730,208 bytes | `7671c0c3…daf6ed` |
| `qwen2.5-1.5b-instruct-q4_0` | 1,066,227,232 bytes | `dcd819ff…647bbfdb` |

Both files are pinned to a Hugging Face revision. Their hashes were checked
against Hugging Face's records, and both were run in llama.cpp before being
added.

## In the app

- **Loading.** If the GPU fails to initialise, the model is reloaded on the
  CPU, so the phone still works.
- **Contribute screen.** Lists GPU-ready models first, and warns when the
  chosen model will run mostly on the CPU. While contributing, it shows
  "Runs on: GPU (…)" or "CPU (reason)", plus the speed of the last answer.
- **Models screen.** Marks models the phone's GPU can accelerate.

## On the network

- **Heartbeats** carry `accelerators`: `["gpu","opencl"]`, `["gpu","metal"]`
  or `["cpu"]`. The admin console shows them next to each worker.
- **Ranking.** These tags are the phone's own claim and are used for display
  only. The scheduler ranks workers by the throughput the coordinator
  measures itself, so a phone using its GPU wins more jobs because it is
  faster, not because it says so.
- **Phones-only mode.** `SCHEDULER_MOBILE_ONLY=true` on the coordinator
  stops servers from being chosen. With no eligible phone, a job waits in the
  queue until its deadline instead of going to a server.
- **Earnings.** The phone's owner earns credits for each answer
  (`WORKER_REWARD_BPS`, 70% by default), exactly as before.

## Verification (2026-12-05)

The setup:

- the coordinator ran with `SCHEDULER_MOBILE_ONLY=true`;
- a Go server worker served `qwen2.5-0.5b-instruct-q4_0`, which it downloaded
  and hash-checked itself;
- the app's worker code ran with llama-server as the stand-in for llama.rn.

`LIVE_MOBILE_ONLY=1 npx jest __tests__/liveMobileWorker.test.ts`: 4 of 4
tests passed.

- **No phone online:** a job stayed `QUEUED` even though the server was
  online.
- **A phone enrolled:** the phone answered it ("Two planets are the Earth and
  Mars.").
- **Reporting:** the phone's `accelerators` reached the coordinator.
- **Database:** all 3 job attempts in the run went to phones and none to the
  server.

**Not verified:** GPU execution itself. No phone or emulator was available,
so neither Metal nor OpenCL was exercised; the stand-in ran on the CPU and
reported `["cpu"]`. The first test on a real Adreno 700+ phone should confirm
that the Contribute screen shows "Runs on: GPU" and how fast it is.

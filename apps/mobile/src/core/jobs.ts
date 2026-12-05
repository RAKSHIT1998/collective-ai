// Shared-inference job following with resumable streaming.
//
// The coordinator keeps an ordered, durable event log per job. We track the
// last sequence number applied; after any disconnect (network loss, app
// backgrounded, process killed) we reconnect with ?after=<seq> and receive
// exactly the events we missed. Generation itself continues server-side
// while the phone is away, so nothing is lost and nothing is re-run.
import { ApiClient, ApiError } from './api';
import { SSEParser } from './sse';

/** Opens a streaming HTTP GET; calls onText with decoded chunks. */
export type StreamTransport = (
  url: string,
  headers: Record<string, string>,
  onText: (chunk: string) => void,
  signal: AbortSignal,
) => Promise<{ status: number; body?: string }>;

export interface JobView {
  jobId: string;
  status: string;
  text: string;
  attempt: number;
  lastSeq: number;
  source?: { worker_kind: string; worker_ref: string; region: string };
  usage?: { prompt_tokens: number; completion_tokens: number; credits_charged: number; tokens_per_sec?: number; self_hosted?: boolean };
  error?: string;
  finishReason?: string;
  queueEligibleWorkers?: number;
  /** Set when a worker failed mid-generation and output restarted. */
  restarted?: boolean;
}

export const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED']);

export function initialView(jobId: string, lastSeq = 0): JobView {
  return { jobId, status: 'QUEUED', text: '', attempt: 0, lastSeq };
}

/** Pure reducer: applies one event. Events at or below lastSeq are ignored (dedupe). */
export function applyEvent(v: JobView, seq: number, type: string, data: any): JobView {
  if (seq <= v.lastSeq) return v;
  const n: JobView = { ...v, lastSeq: seq };
  switch (type) {
    case 'status':
      n.status = data.status;
      if (data.attempt) n.attempt = data.attempt;
      if (data.status === 'ASSIGNED') n.source = { worker_kind: data.worker_kind, worker_ref: data.worker_ref, region: data.region };
      if (data.status === 'QUEUED' && data.eligible_workers !== undefined) n.queueEligibleWorkers = data.eligible_workers;
      if (data.status === 'RETRYING' && data.reset_output) {
        n.text = '';
        n.restarted = true;
      }
      if (data.error) n.error = data.error;
      if (data.finish_reason) n.finishReason = data.finish_reason;
      break;
    case 'delta':
      n.text = v.text + (data.text ?? '');
      break;
    case 'usage':
      n.usage = data;
      break;
    case 'error':
      n.error = data.message ?? 'error';
      break;
  }
  return n;
}

export interface FollowOptions {
  api: ApiClient;
  transport: StreamTransport;
  jobId: string;
  fromSeq?: number;
  onUpdate: (v: JobView) => void;
  signal: AbortSignal;
  /** Called between reconnect attempts; default exponential backoff to 15 s. */
  sleep?: (ms: number) => Promise<void>;
  maxReconnects?: number;
}

/** Follows a job until it is terminal, reconnecting with resume as needed. */
export async function followJob(o: FollowOptions): Promise<JobView> {
  let view = initialView(o.jobId, o.fromSeq ?? 0);
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let failures = 0;
  const max = o.maxReconnects ?? 50;
  while (!o.signal.aborted) {
    const token = await o.api.accessToken();
    const parser = new SSEParser((e) => {
      let data: any;
      try {
        data = JSON.parse(e.data);
      } catch {
        return;
      }
      view = applyEvent(view, Number(e.id ?? 0), e.event, data);
      o.onUpdate(view);
    });
    try {
      const res = await o.transport(
        `${o.api.baseUrl}/v1/inference/jobs/${o.jobId}/stream?after=${view.lastSeq}`,
        token ? { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' } : {},
        (chunk) => parser.push(chunk),
        o.signal,
      );
      if (res.status === 401) {
        await o.api.refresh();
        continue;
      }
      if (res.status === 404) throw new ApiError(404, 'job_not_found', 'This request no longer exists.');
      if (res.status >= 400) throw new ApiError(res.status, 'stream_error', 'Stream failed');
      if (TERMINAL.has(view.status)) return view;
      failures = 0; // stream ended cleanly before terminal (server restart): resume
    } catch (e) {
      if (o.signal.aborted) break;
      if (e instanceof ApiError && e.status !== 0 && e.status < 500) throw e;
      failures++;
      if (failures > max) throw e;
      await sleep(Math.min(15000, 500 * 2 ** Math.min(failures, 5)));
    }
  }
  return view;
}

/** Idempotency key generator: one per user action, reused across retries. */
export function newIdempotencyKey(rand: () => number = Math.random): string {
  const hex = () => Math.floor(rand() * 0x100000000).toString(16).padStart(8, '0');
  return `m-${Date.now().toString(36)}-${hex()}${hex()}`;
}

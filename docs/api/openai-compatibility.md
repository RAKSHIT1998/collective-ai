# OpenAI-compatible API

`POST /v1/chat/completions` accepts a subset of the OpenAI Chat Completions
request and returns OpenAI-shaped responses, streaming or not. Requests are
executed as shared jobs on contributor workers with the same scheduling,
retry and credit rules as app requests.

## Authentication

`Authorization: Bearer cai_sk_…` — create keys in the web console
(Developer) or with `POST /v1/developer/api-keys`. Keys are stored only as
SHA-256 hashes; the secret is shown once. Each key has its own per-minute
rate limit (`rate_limit_per_min`, default 60).

## Supported request fields

| Field | Notes |
|---|---|
| `model` | A model id from `GET /v1/models` with `status: approved`. |
| `messages` | Roles `system`, `developer` (treated as `system`), `user`, `assistant`. `content` may be a string or an array of `{"type":"text"}` parts. The last message must be from the user. Limits: 200 messages, 32 000 characters per message, 120 000 total. |
| `max_tokens` / `max_completion_tokens` | 1–4096 and below the model context. Default 512. |
| `temperature` | 0–2. |
| `top_p` | 0–1. |
| `seed` | Passed to llama.cpp; determinism is best effort across different workers. |
| `stop` | String or array. |
| `stream` | Server-sent events, `data: [DONE]` terminator. |
| `stream_options` | `include_usage` adds a final chunk with `usage`. |
| `n` | Only `1`. |
| `user` | Accepted and ignored. |

Any other field is **rejected** with HTTP 400 `unsupported_parameter` rather
than silently ignored: tools/function calling, `response_format`, `logprobs`,
`logit_bias`, images, audio and `frequency_penalty`/`presence_penalty` are not
implemented.

## Differences from OpenAI

- **Privacy:** prompts are processed on third-party contributor hardware and
  are readable by that worker. This is not end-to-end encrypted.
- **Retries:** if a worker fails before any token is sent, the job is retried
  on another worker transparently. If it fails *after* tokens were streamed,
  the stream ends with an error event and the job is cancelled — we never
  splice output from two different workers into one response.
- **Capacity:** with no eligible worker the request fails fast with HTTP 503
  `no_shared_capacity`; if queued but not picked up within the queue timeout
  (default 60 s) it expires and the reserved credits are released.
- **Billing:** credits are reserved up front from `max_tokens` and settled on
  completion at the model's per-million-token prices; token counts reported
  by workers are bounded by the coordinator.
- **Errors** use the OpenAI shape: `{"error":{"type","code","message","param"}}`.

## Example

```bash
curl "$COORDINATOR/v1/chat/completions" \
  -H "Authorization: Bearer $COLLECTIVE_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"qwen2.5-0.5b-instruct-q4_k_m","stream":true,
       "messages":[{"role":"user","content":"Hello"}]}'
```

Works with the official OpenAI SDKs by setting `base_url` to
`$COORDINATOR/v1`. `make e2e` exercises the streaming path against a live
coordinator.

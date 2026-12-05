package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/collective-ai/collective/backend/internal/auth"
	"github.com/collective-ai/collective/backend/internal/httpx"
	"github.com/collective-ai/collective/backend/internal/inference"
	"github.com/collective-ai/collective/network/protocol"
)

// Supported subset of the OpenAI Chat Completions request. Any other field
// is rejected with 400 rather than silently ignored.
var openAIAllowed = map[string]bool{
	"model": true, "messages": true, "max_tokens": true, "max_completion_tokens": true, "temperature": true,
	"top_p": true, "stream": true, "stop": true, "seed": true, "n": true, "user": true, "stream_options": true,
}

type oaiRequest struct {
	Model               string          `json:"model"`
	Messages            []oaiMessage    `json:"messages"`
	MaxTokens           *int            `json:"max_tokens"`
	MaxCompletionTokens *int            `json:"max_completion_tokens"`
	Temperature         *float64        `json:"temperature"`
	TopP                *float64        `json:"top_p"`
	Stream              bool            `json:"stream"`
	Stop                json.RawMessage `json:"stop"`
	Seed                *int64          `json:"seed"`
	N                   *int            `json:"n"`
	User                string          `json:"user"`
	StreamOptions       *struct {
		IncludeUsage bool `json:"include_usage"`
	} `json:"stream_options"`
}

type oaiMessage struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
}

func oaiError(w http.ResponseWriter, status int, typ, code, msg string, param string) {
	var p any
	if param != "" {
		p = param
	}
	httpx.JSON(w, status, map[string]any{"error": map[string]any{"message": msg, "type": typ, "code": code, "param": p}})
}

func oaiFromAPIError(w http.ResponseWriter, err error) {
	e, ok := err.(*httpx.Error)
	if !ok {
		oaiError(w, 500, "server_error", "internal_error", "an internal error occurred", "")
		return
	}
	typ := "invalid_request_error"
	switch {
	case e.Status == 401:
		typ = "authentication_error"
	case e.Status == 402:
		typ = "insufficient_quota"
	case e.Status == 429:
		typ = "rate_limit_error"
	case e.Status >= 500:
		typ = "server_error"
	}
	param := ""
	if f, ok := e.Details["field"].(string); ok {
		param = f
	}
	oaiError(w, e.Status, typ, e.Code, e.Message, param)
}

func parseOAI(body []byte) (*oaiRequest, *inference.SubmitRequest, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, nil, httpx.E(400, "invalid_json", "request body must be a JSON object")
	}
	var unsupported []string
	for k := range raw {
		if !openAIAllowed[k] {
			unsupported = append(unsupported, k)
		}
	}
	if len(unsupported) > 0 {
		sort.Strings(unsupported)
		return nil, nil, &httpx.Error{Status: 400, Code: "unsupported_parameter",
			Message: "unsupported parameter(s): " + strings.Join(unsupported, ", ") + ". See docs/api/openai-compatibility.md",
			Details: map[string]any{"field": unsupported[0]}}
	}
	var o oaiRequest
	if err := json.Unmarshal(body, &o); err != nil {
		return nil, nil, httpx.E(400, "invalid_json", err.Error())
	}
	if o.N != nil && *o.N != 1 {
		return nil, nil, httpx.Invalid("n", "only n=1 is supported")
	}
	sr := &inference.SubmitRequest{Model: o.Model}
	for i, m := range o.Messages {
		role := m.Role
		if role == "developer" {
			role = "system"
		}
		text, err := contentText(m.Content)
		if err != nil {
			return nil, nil, httpx.Invalid(fmt.Sprintf("messages[%d].content", i), err.Error())
		}
		sr.Messages = append(sr.Messages, protocol.ChatMessage{Role: role, Content: text})
	}
	if o.MaxCompletionTokens != nil {
		sr.Params.MaxTokens = *o.MaxCompletionTokens
	} else if o.MaxTokens != nil {
		sr.Params.MaxTokens = *o.MaxTokens
	}
	sr.Params.Temperature, sr.Params.TopP, sr.Params.Seed = o.Temperature, o.TopP, o.Seed
	if len(o.Stop) > 0 && string(o.Stop) != "null" {
		var one string
		if json.Unmarshal(o.Stop, &one) == nil {
			sr.Params.Stop = []string{one}
		} else if err := json.Unmarshal(o.Stop, &sr.Params.Stop); err != nil {
			return nil, nil, httpx.Invalid("stop", "stop must be a string or array of strings")
		}
	}
	return &o, sr, nil
}

// contentText accepts a string or an array of {"type":"text"} parts.
func contentText(raw json.RawMessage) (string, error) {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s, nil
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &parts); err != nil {
		return "", fmt.Errorf("content must be a string or an array of text parts")
	}
	var b strings.Builder
	for _, p := range parts {
		if p.Type != "text" {
			return "", fmt.Errorf("content part type %q is not supported (text only)", p.Type)
		}
		b.WriteString(p.Text)
	}
	return b.String(), nil
}

// chatCompletions implements POST /v1/chat/completions on top of the job
// system: one request = one job, so it inherits leasing, retries, metering
// and credit settlement.
func (s *Server) chatCompletions(w http.ResponseWriter, r *http.Request) error {
	body, err := httpx.ReadBody(r, 512<<10)
	if err != nil {
		oaiFromAPIError(w, err)
		return nil
	}
	o, sr, err := parseOAI(body)
	if err != nil {
		oaiFromAPIError(w, err)
		return nil
	}
	sr.IdempotencyKey = r.Header.Get("Idempotency-Key")
	if sr.IdempotencyKey == "" {
		sr.IdempotencyKey = "oai_" + auth.RandomToken("", 12)
	}
	p := auth.FromContext(r.Context())
	job, err := s.Inference.Submit(r.Context(), p, *sr)
	if err != nil {
		oaiFromAPIError(w, err)
		return nil
	}
	id := "chatcmpl-" + strings.ReplaceAll(job.ID, "-", "")
	created := job.CreatedAt.Unix()
	if !o.Stream {
		return s.chatCompletionsBlocking(w, r, job.ID, id, created, sr.Model)
	}

	f, err := sse(w)
	if err != nil {
		return err
	}
	write := func(v any) error {
		b, _ := json.Marshal(v)
		_, err := fmt.Fprintf(w, "data: %s\n\n", b)
		f.Flush()
		return err
	}
	chunk := func(delta map[string]any, finish any) map[string]any {
		return map[string]any{"id": id, "object": "chat.completion.chunk", "created": created, "model": sr.Model,
			"choices": []map[string]any{{"index": 0, "delta": delta, "finish_reason": finish}}}
	}
	if err := write(chunk(map[string]any{"role": "assistant", "content": ""}, nil)); err != nil {
		return nil
	}
	streamed := false
	var usage map[string]any
	_ = s.follow(r, job.ID, 0, func(e inference.Event) error {
		var d map[string]any
		_ = json.Unmarshal(e.Data, &d)
		switch e.Type {
		case "delta":
			streamed = true
			return write(chunk(map[string]any{"content": d["text"]}, nil))
		case "usage":
			usage = map[string]any{"prompt_tokens": d["prompt_tokens"], "completion_tokens": d["completion_tokens"]}
			pt, _ := d["prompt_tokens"].(float64)
			ct, _ := d["completion_tokens"].(float64)
			usage["total_tokens"] = pt + ct
		case "status":
			st, _ := d["status"].(string)
			switch st {
			case inference.Retrying:
				// OpenAI streams can't retract text. If output was already
				// sent, end the stream with an error instead of splicing two
				// different generations together.
				if streamed {
					_ = write(map[string]any{"error": map[string]any{"type": "server_error", "code": "worker_lost",
						"message": "the worker serving this request failed mid-stream; retry the request"}})
					_, _ = s.Inference.Cancel(r.Context(), p.UserID, job.ID)
					return fmt.Errorf("aborted")
				}
			case inference.Completed:
				fr, _ := d["finish_reason"].(string)
				_ = write(chunk(map[string]any{}, fr))
				if o.StreamOptions != nil && o.StreamOptions.IncludeUsage && usage != nil {
					_ = write(map[string]any{"id": id, "object": "chat.completion.chunk", "created": created, "model": sr.Model,
						"choices": []any{}, "usage": usage})
				}
			case inference.Failed, inference.Expired, inference.Cancelled:
				msg, _ := d["error"].(string)
				if msg == "" {
					msg = strings.ToLower(st)
				}
				_ = write(map[string]any{"error": map[string]any{"type": "server_error", "code": strings.ToLower(st), "message": msg}})
			}
		}
		return nil
	}, func() error { _, err := fmt.Fprint(w, ": keepalive\n\n"); f.Flush(); return err })
	_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	f.Flush()
	return nil
}

func (s *Server) chatCompletionsBlocking(w http.ResponseWriter, r *http.Request, jobID, id string, created int64, model string) error {
	_ = s.follow(r, jobID, 0, func(e inference.Event) error { return nil }, func() error { return nil })
	if r.Context().Err() != nil {
		return nil
	}
	final, err := s.Inference.Get(r.Context(), "", jobID)
	if err != nil {
		return err
	}
	if final.Status != inference.Completed {
		msg := "the request did not complete"
		if final.Error != nil {
			msg = *final.Error
		}
		code := 502
		if final.Status == inference.Expired {
			code = 503
		}
		oaiError(w, code, "server_error", strings.ToLower(final.Status), msg, "")
		return nil
	}
	fr := "stop"
	if final.FinishReason != nil {
		fr = *final.FinishReason
	}
	w.Header().Set("X-Collective-Job-Id", jobID)
	httpx.JSON(w, 200, map[string]any{
		"id": id, "object": "chat.completion", "created": created, "model": model,
		"choices": []map[string]any{{"index": 0, "message": map[string]any{"role": "assistant", "content": final.Output}, "finish_reason": fr}},
		"usage": map[string]any{"prompt_tokens": final.PromptTokens, "completion_tokens": final.CompletionTokens,
			"total_tokens": final.PromptTokens + final.CompletionTokens},
		"system_fingerprint": nil,
		"x_collective":       map[string]any{"job_id": jobID, "credits_charged": final.CreditsCharged, "source": final.Source},
	})
	return nil
}

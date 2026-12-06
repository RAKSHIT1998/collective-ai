// Package httpx provides consistent JSON errors, request decoding with
// limits, request IDs and common middleware.
package httpx

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"time"
)

// Error is an API error with a stable machine-readable code.
type Error struct {
	Status  int            `json:"-"`
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// E constructs an API error.
func E(status int, code, msg string) *Error { return &Error{Status: status, Code: code, Message: msg} }

// Common errors.
var (
	ErrUnauthorized = E(http.StatusUnauthorized, "unauthorized", "authentication required")
	ErrForbidden    = E(http.StatusForbidden, "forbidden", "you do not have access to this resource")
	ErrNotFound     = E(http.StatusNotFound, "not_found", "resource not found")
)

// Invalid returns a 400 validation error.
func Invalid(field, msg string) *Error {
	return &Error{Status: 400, Code: "invalid_request", Message: msg, Details: map[string]any{"field": field}}
}

type ctxKey int

const requestIDKey ctxKey = 1

// RequestID returns the request id from context.
func RequestID(ctx context.Context) string {
	s, _ := ctx.Value(requestIDKey).(string)
	return s
}

// JSON writes a JSON response.
func JSON(w http.ResponseWriter, status int, v any) {
	// List responses always carry an array: a nil slice would encode as null.
	if m, ok := v.(map[string]any); ok {
		if d, ok := m["data"]; ok {
			if rv := reflect.ValueOf(d); rv.Kind() == reflect.Slice && rv.IsNil() {
				m["data"] = []any{}
			}
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if v != nil {
		_ = json.NewEncoder(w).Encode(v)
	}
}

// WriteError renders err; unknown errors become an opaque 500 and are logged.
func WriteError(w http.ResponseWriter, r *http.Request, err error) {
	var apiErr *Error
	if !errors.As(err, &apiErr) {
		slog.Error("internal error", "err", err, "request_id", RequestID(r.Context()), "path", r.URL.Path)
		apiErr = E(500, "internal_error", "an internal error occurred")
	}
	JSON(w, apiErr.Status, map[string]any{"error": apiErr, "request_id": RequestID(r.Context())})
}

// Decode reads a JSON body of at most maxBytes, rejecting unknown fields.
func Decode(r *http.Request, dst any, maxBytes int64) error {
	body, err := ReadBody(r, maxBytes)
	if err != nil {
		return err
	}
	return DecodeBytes(body, dst)
}

// DecodeBytes decodes a JSON payload strictly.
func DecodeBytes(body []byte, dst any) error {
	dec := json.NewDecoder(strings.NewReader(string(body)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return E(400, "invalid_json", fmt.Sprintf("request body is not valid: %v", err))
	}
	return nil
}

// ReadBody reads at most maxBytes from the body.
func ReadBody(r *http.Request, maxBytes int64) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return nil, E(400, "invalid_body", "could not read request body")
	}
	if int64(len(b)) > maxBytes {
		return nil, E(413, "payload_too_large", fmt.Sprintf("request body exceeds %d bytes", maxBytes))
	}
	return b, nil
}

// HandlerFunc is an http handler that returns an error.
type HandlerFunc func(w http.ResponseWriter, r *http.Request) error

// H adapts a HandlerFunc.
func H(f HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := f(w, r); err != nil {
			WriteError(w, r, err)
		}
	}
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (s *statusWriter) WriteHeader(c int) { s.status = c; s.ResponseWriter.WriteHeader(c) }
func (s *statusWriter) Flush() {
	if f, ok := s.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}
func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }

// Middleware assigns request IDs, recovers panics, sets security headers and
// logs requests (method, path, status, duration — never bodies or headers).
func Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("X-Request-Id")
		if id == "" || len(id) > 64 {
			b := make([]byte, 12)
			_, _ = rand.Read(b)
			id = hex.EncodeToString(b)
		}
		r = r.WithContext(context.WithValue(r.Context(), requestIDKey, id))
		w.Header().Set("X-Request-Id", id)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		sw := &statusWriter{ResponseWriter: w, status: 200}
		start := time.Now()
		defer func() {
			if p := recover(); p != nil {
				slog.Error("panic", "panic", p, "request_id", id)
				WriteError(sw, r, fmt.Errorf("panic: %v", p))
			}
			slog.Info("http", "method", r.Method, "path", r.URL.Path, "status", sw.status,
				"ms", time.Since(start).Milliseconds(), "request_id", id)
		}()
		next.ServeHTTP(sw, r)
	})
}

// RelayCORS opens the account-free relay API (/v1/relay/) to web clients
// on any origin. It uses no cookies: requests carry their own proof (proof
// of work, a key signature or a bearer token), so a wildcard origin gives
// a page nothing it couldn't do with a plain HTTP client.
func RelayCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1/relay/") && r.Header.Get("Origin") != "" {
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Collective-Pubkey, X-Collective-Ts, X-Collective-Sig, X-Collective-Pow")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
			w.Header().Set("Access-Control-Max-Age", "600")
			if r.Method == http.MethodOptions {
				w.WriteHeader(204)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// CORS allows the configured browser origins.
func CORS(origins []string, next http.Handler) http.Handler {
	allowed := map[string]bool{}
	for _, o := range origins {
		allowed[o] = true
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if o := r.Header.Get("Origin"); o != "" && allowed[o] {
			w.Header().Set("Access-Control-Allow-Origin", o)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key, Last-Event-ID")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Max-Age", "600")
			if r.Method == http.MethodOptions {
				w.WriteHeader(204)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// ClientIP returns the remote IP, honoring X-Forwarded-For only if trusted.
func ClientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			return strings.TrimSpace(strings.Split(xff, ",")[0])
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// IntQuery parses an integer query parameter with bounds.
func IntQuery(r *http.Request, key string, def, min, max int) (int, error) {
	v := r.URL.Query().Get(key)
	if v == "" {
		return def, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < min || n > max {
		return 0, Invalid(key, fmt.Sprintf("%s must be an integer between %d and %d", key, min, max))
	}
	return n, nil
}

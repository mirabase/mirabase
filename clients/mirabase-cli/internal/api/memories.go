package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
)

// MemoryChars is the longest memory the API takes.
const MemoryChars = 2000

// memoryNotePrefix starts the session_id of a memory sent for approval, as the engine's own mira_save tool does. The
// engine then knows that the sender wrote the note itself, and never reads an instruction to forget something in it.
const memoryNotePrefix = "mira_save:memory:"

// CreateMemory writes a memory. stored is false when the same statement was already there, which is then returned. raw
// is the memory as the server sent it. id makes a repeated request harmless.
func (c *Client) CreateMemory(ctx context.Context, in CreateMemoryRequest, id string) (memory *Memory, raw json.RawMessage, stored bool, err error) {
	memory = &Memory{}
	err = c.exchange(ctx, "/v2/memories", map[string]string{"Idempotency-Key": id}, in, false, bodyIdle,
		func(resp *http.Response, body io.Reader) (err error) {
			stored = resp.StatusCode == http.StatusCreated
			raw, err = decodeRaw(body, memory)
			return err
		})
	return memory, raw, stored, err
}

// ProposeMemory sends a statement for approval, for a key that may not put memories into effect itself. The API has no
// call for that alone: the statement is stored as a one-message conversation, and the memory the server draws from it
// is a candidate that waits for review. The server is asked to answer only when that is done, for up to 10 seconds; the
// receipt says how far it came.
func (c *Client) ProposeMemory(ctx context.Context, space, text, id string) (*IngestReceipt, json.RawMessage, error) {
	type message struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	in := struct {
		Kind          string    `json:"kind"`
		SessionID     string    `json:"session_id"`
		Messages      []message `json:"messages"`
		RedactSecrets bool      `json:"redact_secrets"`
	}{"conversation", memoryNotePrefix + id, []message{{"user", text}}, true}
	headers := map[string]string{"Idempotency-Key": id, "Prefer": "wait=10; for=memories"}
	receipt := &IngestReceipt{}
	var raw json.RawMessage
	err := c.exchange(ctx, spacePath(space)+"/ingest", headers, in, false, bodyIdle,
		func(_ *http.Response, body io.Reader) (err error) {
			raw, err = decodeRaw(body, receipt)
			return err
		})
	return receipt, raw, err
}

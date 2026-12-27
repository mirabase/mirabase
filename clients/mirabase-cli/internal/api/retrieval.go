package api

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Limits of the API, checked before a request is sent.
const (
	SearchQueryChars   = 1000
	SearchMaxHits      = 50
	AnswerChars        = 4000
	AnswerNotAvailable = "answer_not_configured" // error code: the deployment has no answer model
)

// SearchRequest is the part of the API's search request the CLI sends.
type SearchRequest struct {
	Query string `json:"query"`
	// SpaceIDs is empty for every Space the key can read.
	SpaceIDs []string `json:"space_ids,omitempty"`
	Path     string   `json:"path,omitempty"`
	Include  []string `json:"include,omitempty"`
	Limit    int      `json:"limit,omitempty"`
}

// SearchResult is a search response. Raw is the response as the server sent it, with every field.
type SearchResult struct {
	Data              []SearchHit       `json:"data"`
	Partial           bool              `json:"partial"`
	PendingProcessing PendingProcessing `json:"pending_processing"`
	Raw               json.RawMessage   `json:"-"`
}

// Search finds passages. It only reads, so a busy server or a dropped connection is tried again like a GET; with id,
// the server charges for it once.
func (c *Client) Search(ctx context.Context, in SearchRequest, id string) (*SearchResult, error) {
	out := &SearchResult{}
	err := c.exchange(ctx, "/v2/retrieval/search", map[string]string{"Idempotency-Key": id}, in, true, bodyIdle,
		func(_ *http.Response, body io.Reader) (err error) {
			out.Raw, err = decodeRaw(body, out)
			return err
		})
	return out, err
}

// AnswerRequest is the part of the API's answer request the CLI sends.
type AnswerRequest struct {
	Question string   `json:"question"`
	SpaceIDs []string `json:"space_ids,omitempty"`
}

// AnswerEvents is told what a streamed answer sends before it is complete. Both functions may be nil.
type AnswerEvents struct {
	// Delta receives the next piece of the text.
	Delta func(text string)
	// Replace says that the text so far does not count: the answer that is returned stands in its place.
	Replace func()
}

const (
	// The server sends a comment every 15 seconds while it works on an answer: three missing ones mean that the
	// connection is dead.
	answerIdle = 45 * time.Second
	// The longest answer, with its sources, that is read.
	answerMaxBytes = 16 << 20
)

// bodyIdle is how long a response that has started may stay silent before it counts as lost. A variable for tests.
var bodyIdle = 45 * time.Second

// Ask asks a question and returns the complete answer, and the answer as the server sent it. The answer is streamed,
// so a long one does not run into a timeout. A question that reached the server is not sent again: answers are paid for.
func (c *Client) Ask(ctx context.Context, in AnswerRequest, on AnswerEvents) (*Answer, json.RawMessage, error) {
	return c.ask(ctx, in, on, answerIdle)
}

func (c *Client) ask(ctx context.Context, in AnswerRequest, on AnswerEvents, idle time.Duration) (answer *Answer, raw json.RawMessage, err error) {
	body := struct {
		AnswerRequest
		Stream bool `json:"stream"`
	}{in, true}
	err = c.exchange(ctx, "/v2/retrieval/answer", map[string]string{"Accept": "text/event-stream, application/json"}, body, false, idle,
		func(resp *http.Response, body io.Reader) (err error) {
			answer, raw, err = readAnswer(body, resp.Header.Get("Content-Type"), on)
			return err
		})
	return answer, raw, err
}

// exchange posts in and hands the response to read. It gives up when the server sends nothing for idle while read waits
// for more; the time read spends on what has arrived, such as on a paused terminal, does not count.
func (c *Client) exchange(ctx context.Context, p string, headers map[string]string, in any, reads bool, idle time.Duration, read func(resp *http.Response, body io.Reader) error) error {
	reqCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	resp, err := c.send(reqCtx, http.MethodPost, p, nil, headers, in, reads)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	watchdog := time.AfterFunc(idle, func() {
		cancel(fmt.Errorf("the server sent nothing for %s, so its response is incomplete", idle))
	})
	defer watchdog.Stop()
	err = read(resp, &watchedReader{r: resp.Body, idle: idle, watchdog: watchdog})
	if err != nil && ctx.Err() == nil && context.Cause(reqCtx) != nil {
		err = context.Cause(reqCtx)
	}
	return err
}

// watchedReader runs the watchdog only while a read waits for the server.
type watchedReader struct {
	r        io.Reader
	idle     time.Duration
	watchdog *time.Timer
}

func (w *watchedReader) Read(p []byte) (int, error) {
	w.watchdog.Reset(w.idle)
	defer w.watchdog.Stop()
	return w.r.Read(p)
}

func readAnswer(r io.Reader, contentType string, on AnswerEvents) (*Answer, json.RawMessage, error) {
	if !strings.Contains(strings.ToLower(contentType), "text/event-stream") {
		// Something between the CLI and the server did not pass the stream on: the answer arrives in one piece.
		answer := &Answer{}
		raw, err := decodeRaw(r, answer)
		return answer, raw, err
	}
	in := bufio.NewReader(r)
	for {
		event, data, err := readEvent(in)
		if err != nil {
			if errors.Is(err, io.EOF) {
				err = errors.New("the connection ended before the answer was complete")
			}
			return nil, nil, err
		}
		switch event {
		case "delta":
			var d struct {
				Text string `json:"text"`
			}
			if err := json.Unmarshal(data, &d); err != nil {
				return nil, nil, fmt.Errorf("the answer could not be read: %w", err)
			}
			if on.Delta != nil && d.Text != "" {
				on.Delta(d.Text)
			}
		case "replace":
			if on.Replace != nil {
				on.Replace()
			}
		case "final":
			answer := &Answer{}
			raw, err := decodeRaw(bytes.NewReader(data), answer)
			return answer, raw, err
		case "error":
			var env struct {
				Error Error `json:"error"`
			}
			if json.Unmarshal(data, &env) != nil || env.Error.Code == "" {
				return nil, nil, errors.New("the server stopped answering without giving a reason")
			}
			if env.Error.Status == 0 {
				env.Error.Status = http.StatusInternalServerError
			}
			env.Error.Raw = data
			return nil, nil, &env.Error
		}
	}
}

// readEvent reads the next server-sent event that has data. Comments, which keep the connection alive, and fields the
// CLI does not use are skipped.
func readEvent(in *bufio.Reader) (event string, data []byte, err error) {
	hasData := false
	for {
		line, err := readLine(in, answerMaxBytes-len(data))
		if err != nil {
			return "", nil, err
		}
		if len(line) == 0 {
			if hasData {
				return event, data, nil
			}
			event = ""
			continue
		}
		name, value, _ := bytes.Cut(line, []byte(":"))
		value = bytes.TrimPrefix(value, []byte(" "))
		switch string(name) {
		case "event":
			event = string(value)
		case "data":
			if hasData {
				data = append(data, '\n')
			}
			data, hasData = append(data, value...), true
		}
	}
}

// readLine reads a line of at most limit bytes and returns it without its line break.
func readLine(in *bufio.Reader, limit int) ([]byte, error) {
	var line []byte
	for {
		part, err := in.ReadSlice('\n')
		line = append(line, part...)
		if len(line) > limit {
			return nil, errTooLarge
		}
		if err == nil {
			return bytes.TrimSuffix(line[:len(line)-1], []byte("\r")), nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return nil, err
		}
	}
}

var errTooLarge = fmt.Errorf("the server's response is larger than %d MiB", answerMaxBytes>>20)

// decodeRaw reads a JSON body into out and returns it as it was sent.
func decodeRaw(r io.Reader, out any) (json.RawMessage, error) {
	raw, err := io.ReadAll(io.LimitReader(r, answerMaxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > answerMaxBytes {
		return nil, errTooLarge
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return nil, fmt.Errorf("the server's response could not be read: %w", err)
	}
	return raw, nil
}

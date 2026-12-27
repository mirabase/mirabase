package syncer_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

// slowLink stands for a link on which part URLs expire: each one lasts for `life` part uploads after it was signed.
type slowLink struct {
	h      http.Handler
	life   int
	status int

	mu     sync.Mutex
	sent   int
	signed map[string]int
	log    []string
}

func (l *slowLink) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if l.refuse(w, r) {
		return
	}
	l.h.ServeHTTP(w, r)
}

func (l *slowLink) refuse(w http.ResponseWriter, r *http.Request) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if strings.HasSuffix(r.URL.Path, "/parts") {
		b, _ := io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(b))
		var in struct {
			Parts []int `json:"part_numbers"`
		}
		json.Unmarshal(b, &in)
		for _, n := range in.Parts {
			l.signed[fmt.Sprint(n)] = l.sent
		}
		l.log = append(l.log, fmt.Sprint("sign ", in.Parts))
	}
	if strings.HasPrefix(r.URL.Path, "/__fake/part/") {
		n := filepath.Base(r.URL.Path)
		if l.sent-l.signed[n] >= l.life {
			l.log = append(l.log, "expired "+n)
			w.WriteHeader(l.status)
			io.WriteString(w, `{"error":{"code":"upload_expired","message":"upload signed url has expired"}}`)
			return true
		}
		l.sent++
		l.log = append(l.log, "part "+n)
	}
	return false
}

// bigFile writes a file of `parts` parts of the fake server.
func bigFile(t *testing.T, r *rig, parts int) {
	t.Helper()
	bigFileAt(t, filepath.Join(r.dir, "big.bin"), parts)
}

func bigFileAt(t *testing.T, p string, parts int) {
	t.Helper()
	write(t, p, "")
	if err := os.Truncate(p, int64(parts)*8<<20-5); err != nil {
		t.Fatal(err)
	}
}

func TestBigFileContinuesWhenAPartURLHasExpired(t *testing.T) {
	for _, status := range []int{403, 422} { // S3, and the local object store of an older engine
		l := &slowLink{h: fakeserver.New(fakeserver.Options{Key: "k"}), life: 1, status: status, signed: map[string]int{}}
		r := newRigOn(t, l)
		bigFile(t, r, 3)
		if res, _ := r.once(t); len(res.Failed) > 0 {
			t.Fatalf("status %d: %+v, log %v", status, res.Failed, l.log)
		}
		if _, ok := r.remote(t, "/big.bin"); !ok {
			t.Fatalf("status %d: not on the server", status)
		}
		want := []string{"sign [1 2 3]", "part 1", "expired 2", "sign [2]", "part 2", "expired 3", "sign [3]", "part 3"}
		if !slices.Equal(l.log, want) {
			t.Fatalf("status %d: log %v", status, l.log)
		}
	}
}

func TestBigFileGivesUpWhenANewPartURLIsRefusedToo(t *testing.T) {
	l := &slowLink{h: fakeserver.New(fakeserver.Options{Key: "k"}), status: 403, signed: map[string]int{}}
	r := newRigOn(t, l)
	bigFile(t, r, 3)
	res, _ := r.once(t)
	if want := []string{"sign [1 2 3]", "expired 1", "sign [1]", "expired 1"}; len(res.Failed) != 1 || !slices.Equal(l.log, want) {
		t.Fatalf("failed %+v, log %v", res.Failed, l.log)
	}
}

func TestBigFileSignsAFewPartsAtATime(t *testing.T) {
	l := &slowLink{h: fakeserver.New(fakeserver.Options{Key: "k"}), life: 4, status: 403, signed: map[string]int{}}
	r := newRigOn(t, l)
	bigFile(t, r, 6)
	r.once(t)
	want := []string{"sign [1 2 3 4]", "part 1", "part 2", "part 3", "part 4", "sign [5 6]", "part 5", "part 6"}
	if !slices.Equal(l.log, want) {
		t.Fatalf("log %v", l.log)
	}
}

func TestBigFileWhosePartAnswerWasLost(t *testing.T) {
	h := fakeserver.New(fakeserver.Options{Key: "k"})
	var puts []string
	r := newRigOn(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasPrefix(req.URL.Path, "/__fake/part/") {
			n := filepath.Base(req.URL.Path)
			puts = append(puts, n)
			if n == "2" {
				h.ServeHTTP(httptest.NewRecorder(), req)
				panic(http.ErrAbortHandler)
			}
		}
		h.ServeHTTP(w, req)
	}))
	bigFile(t, r, 3)
	if res, _ := r.once(t); len(res.Failed) > 0 {
		t.Fatalf("%+v", res.Failed)
	}
	if _, ok := r.remote(t, "/big.bin"); !ok || !slices.Equal(puts, []string{"1", "2", "3"}) {
		t.Fatalf("on the server %v, parts sent %v", ok, puts)
	}
}

// The first upload is cut off after one part, and its session has ended when the sync runs again.
func TestBigFileWhoseUploadSessionHasEnded(t *testing.T) {
	for name, gone := range map[string]struct {
		status int
		code   string
	}{
		"expired":   {422, "upload_expired"},
		"aborted":   {409, "upload_not_open"},
		"not there": {404, "not_found"},
	} {
		t.Run(name, func(t *testing.T) {
			h := fakeserver.New(fakeserver.Options{Key: "k"})
			var keys []string
			var first string
			ended := false
			r := newRigOn(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				switch {
				case strings.HasSuffix(req.URL.Path, "/uploads"):
					keys = append(keys, req.Header.Get("Idempotency-Key"))
				case strings.HasSuffix(req.URL.Path, "/parts") && first == "":
					first = req.URL.Path
				case strings.HasPrefix(req.URL.Path, "/__fake/part/") && strings.HasSuffix(req.URL.Path, "/2") && !ended:
					// The link is lost here. The session ends before the next request.
					ended = true
					panic(http.ErrAbortHandler)
				}
				if ended && req.URL.Path == first {
					w.WriteHeader(gone.status)
					fmt.Fprintf(w, `{"error":{"code":%q,"message":"gone"}}`, gone.code)
					return
				}
				h.ServeHTTP(w, req)
			}))
			bigFile(t, r, 3)
			if res, _ := r.once(t); len(res.Failed) > 0 {
				t.Fatalf("%+v, keys %v", res.Failed, keys)
			}
			if _, ok := r.remote(t, "/big.bin"); !ok || len(keys) != 2 || keys[0] == keys[1] {
				t.Fatalf("on the server %v, keys %v", ok, keys)
			}
		})
	}
}

// Nothing was saved of the first upload, so the request that creates it is repeated, and its session has ended.
func TestBigFileWhoseUploadKeyIsUsedUp(t *testing.T) {
	h := fakeserver.New(fakeserver.Options{Key: "k"})
	var keys []string
	r := newRigOn(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasSuffix(req.URL.Path, "/uploads") {
			if keys = append(keys, req.Header.Get("Idempotency-Key")); len(keys) == 1 {
				w.WriteHeader(422)
				io.WriteString(w, `{"error":{"code":"upload_expired","message":"upload session has expired"}}`)
				return
			}
		}
		h.ServeHTTP(w, req)
	}))
	bigFile(t, r, 3)
	if res, _ := r.once(t); len(res.Failed) > 0 || len(keys) != 2 || keys[0] == keys[1] {
		t.Fatalf("%+v, keys %v", res.Failed, keys)
	}
}

// The key belongs to an upload that was completed or aborted. The file may be on the server, and changed there since.
func TestBigFileIsNotSentAgainWhenItsUploadMayBeCompleted(t *testing.T) {
	h := fakeserver.New(fakeserver.Options{Key: "k"})
	creates := 0
	r := newRigOn(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasSuffix(req.URL.Path, "/uploads") {
			creates++
			w.WriteHeader(409)
			io.WriteString(w, `{"error":{"code":"conflict","message":"upload is already completed"}}`)
			return
		}
		h.ServeHTTP(w, req)
	}))
	bigFile(t, r, 3)
	if res, _ := r.once(t); len(res.Failed) != 1 || creates != 1 {
		t.Fatalf("failed %+v, %d uploads started", res.Failed, creates)
	}
}

func TestBigFileWhoseLastPartAndCompletionAnswersWereLost(t *testing.T) {
	h := fakeserver.New(fakeserver.Options{Key: "k"})
	var log []string
	r := newRigOn(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		what := filepath.Base(req.URL.Path)
		if strings.Contains(req.URL.Path, "/uploads") || strings.HasPrefix(req.URL.Path, "/__fake/part/") {
			log = append(log, what)
			if first := !slices.Contains(log[:len(log)-1], what); first && (what == "3" || what == "complete") {
				h.ServeHTTP(httptest.NewRecorder(), req)
				panic(http.ErrAbortHandler)
			}
		}
		h.ServeHTTP(w, req)
	}))
	bigFile(t, r, 3)
	res, _ := r.once(t)
	want := []string{"uploads", "parts", "1", "2", "3", "parts", "complete", "complete"}
	if len(res.Failed) > 0 || !slices.Equal(log, want) {
		t.Fatalf("failed %+v, log %v", res.Failed, log)
	}
}

// Two files upload at once. One is stored, and the process is killed while the other still uploads, so the journal does
// not say that the first one is done. Then somebody changes it on the server.
func TestBigFileStoredBeforeAKillDoesNotOverwriteALaterChange(t *testing.T) {
	h := fakeserver.New(fakeserver.Options{Key: "k"})
	var mu sync.Mutex
	stored, creates, killed := "", 0, false
	waiting, kill := make(chan struct{}), make(chan struct{})
	r := newRigOn(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		mu.Lock()
		if strings.HasSuffix(req.URL.Path, "/uploads") {
			creates++
		}
		hold := false
		if strings.HasSuffix(req.URL.Path, "/complete") && !killed {
			if stored == "" {
				stored = req.URL.Path
			}
			hold = req.URL.Path != stored
		}
		mu.Unlock()
		if hold {
			close(waiting)
			<-kill
			panic(http.ErrAbortHandler)
		}
		h.ServeHTTP(w, req)
	}))
	bigFileAt(t, filepath.Join(r.dir, "a.bin"), 3)
	bigFileAt(t, filepath.Join(r.dir, "z.bin"), 3)
	w, _ := r.start(t)
	<-waiting
	time.Sleep(300 * time.Millisecond) // for what the other upload does after its answer

	// The state as the kill leaves it. The content cache, whose files are big, does not change after this.
	state := map[string][]byte{}
	files := func(do func(p string)) {
		filepath.WalkDir(r.state, func(p string, d os.DirEntry, err error) error {
			if info, e := os.Stat(p); err == nil && e == nil && info.Mode().IsRegular() && info.Size() < 1<<20 {
				do(p)
			}
			return nil
		})
	}
	files(func(p string) { state[p], _ = os.ReadFile(p) })
	mu.Lock()
	killed = true
	mu.Unlock()
	close(kill)
	w.Close()
	files(func(p string) { os.Remove(p) })
	for p, b := range state {
		if err := os.WriteFile(p, b, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	changed := "/a.bin"
	if _, ok := r.remote(t, changed); !ok {
		changed = "/z.bin"
	}
	r.putRemote(t, changed, "changed on another machine")
	res, _ := r.once(t)
	body, _ := r.remote(t, changed)
	if len(res.Failed) > 0 || creates != 2 || body != "changed on another machine" {
		t.Fatalf("failed %+v, %d uploads started, %s has %d bytes", res.Failed, creates, changed, len(body))
	}
	if _, ok := r.remote(t, "/a.bin"); !ok {
		t.Fatal("a.bin is not on the server")
	}
	if _, ok := r.remote(t, "/z.bin"); !ok {
		t.Fatal("z.bin is not on the server")
	}
}

// A file that goes away while it uploads is not completed, and no more part URLs are asked for it.
func TestBigFileThatIsDeletedDuringItsUpload(t *testing.T) {
	for part, want := range map[string][]string{
		"2": {"uploads", "parts", "1", "2", "3", "4"},
		"6": {"uploads", "parts", "1", "2", "3", "4", "parts", "5", "6"},
	} {
		t.Run("part "+part, func(t *testing.T) {
			h := fakeserver.New(fakeserver.Options{Key: "k"})
			var log []string
			var r *rig
			r = newRigOn(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if strings.Contains(req.URL.Path, "/uploads") || strings.HasPrefix(req.URL.Path, "/__fake/part/") {
					if log = append(log, filepath.Base(req.URL.Path)); log[len(log)-1] == part {
						os.Remove(filepath.Join(r.dir, "big.bin"))
					}
				}
				h.ServeHTTP(w, req)
			}))
			bigFile(t, r, 6)
			res, _ := r.once(t)
			if len(res.Failed) > 0 || res.Pending > 0 || !slices.Equal(log, want) {
				t.Fatalf("%+v, log %v", res, log)
			}
			r.gone(t, "/big.bin")
		})
	}
}

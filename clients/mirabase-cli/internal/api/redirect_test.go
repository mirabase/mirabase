package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The key is sent to the scheme, host and port it was given for, and to no other that a redirect names. Nothing here
// leaves 127.0.0.1.
func TestRedirectToAnotherOriginDropsTheKey(t *testing.T) {
	var got []string
	server := func(start func(http.Handler) *httptest.Server, answer http.HandlerFunc) *httptest.Server {
		s := start(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			got = append(got, r.URL.Path+" "+r.Header.Get("Authorization"))
			answer(w, r)
		}))
		t.Cleanup(s.Close)
		return s
	}
	ok := func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "{}") }
	plain := server(httptest.NewServer, ok)
	other := server(httptest.NewTLSServer, ok)
	var front *httptest.Server
	front = server(httptest.NewTLSServer, func(w http.ResponseWriter, r *http.Request) {
		to := map[string]string{
			"/http": plain.URL + "/end",
			"/port": other.URL + "/end",
			"/same": "/end",
		}[r.URL.Path]
		if to == "" {
			ok(w, r)
			return
		}
		http.Redirect(w, r, to, http.StatusTemporaryRedirect)
	})
	c := New(front.URL, "the-key")
	// The two TLS servers have the same test certificate.
	c.http.Transport.(*http.Transport).TLSClientConfig = front.Client().Transport.(*http.Transport).TLSClientConfig.Clone()

	send := map[string]func(p string) (*http.Response, error){
		"do": func(p string) (*http.Response, error) {
			return c.do(context.Background(), http.MethodGet, p, reqOpts{})
		},
		"Forward": func(p string) (*http.Response, error) {
			return c.Forward(context.Background(), http.MethodGet, p, nil, 0, nil)
		},
	}
	for name, f := range send {
		for p, key := range map[string]string{"/http": "", "/port": "", "/same": "Bearer the-key"} {
			got = nil
			resp, err := f(p)
			if err != nil {
				t.Fatal(name, p, err)
			}
			resp.Body.Close()
			if want := p + " Bearer the-key, /end " + key; strings.Join(got, ", ") != want {
				t.Errorf("%s: requests = %q, want %q", name, got, want)
			}
		}
	}
}

// Without the key the server answers 401, so the error says why it was not sent.
func TestRefusedAfterARedirectNamesTheAddress(t *testing.T) {
	refuse := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		io.WriteString(w, `{"error":{"code":"unauthorized","message":"missing API key"}}`)
	}))
	defer refuse.Close()
	front := httptest.NewServer(http.RedirectHandler(refuse.URL+"/v2/whoami", http.StatusMovedPermanently))
	defer front.Close()
	e := call(t, New(front.URL, "k"))
	if !strings.Contains(e.Message, "redirected to "+refuse.URL+",") || !strings.Contains(e.Message, "set MIRABASE_API_URL") {
		t.Errorf("message = %q", e.Message)
	}
	if e := call(t, New(refuse.URL, "k")); e.Message != "missing API key" {
		t.Errorf("message without a redirect = %q", e.Message)
	}
}

func TestTooManyRedirects(t *testing.T) {
	n := 0
	var s *httptest.Server
	s = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n++
		http.Redirect(w, r, s.URL+"/again", http.StatusFound)
	}))
	defer s.Close()
	_, err := New(s.URL, "k").do(context.Background(), http.MethodGet, "/", reqOpts{})
	var e *Error
	if err == nil || errors.As(err, &e) || n != 10 {
		t.Errorf("%d requests, error %v", n, err)
	}
}

// A write that is answered with a redirect was not stored. Go would turn it into a GET, send it to the other address, or,
// when the body cannot be sent again, return the redirect as if it were the answer.
func TestRedirectedWriteIsAnError(t *testing.T) {
	reached := 0
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { reached++ }))
	defer other.Close()
	for _, status := range []int{301, 302, 303, 307, 308} {
		for _, stream := range []bool{true, false} {
			for _, to := range []string{"/elsewhere", other.URL + "/secret-path"} {
				followed := 0
				var s *httptest.Server
				s = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path == "/elsewhere" {
						followed++
						if b, _ := io.ReadAll(r.Body); r.Method != http.MethodPut || string(b) != "text" {
							t.Errorf("%d: followed as %s %q", status, r.Method, b)
						}
						return
					}
					http.Redirect(w, r, to, status)
				}))
				var body io.Reader = strings.NewReader("text")
				if stream {
					body = io.LimitReader(body, 4)
				}
				_, err := New(s.URL, "k").PutFile(context.Background(), "s", "b", "/a.md", body, 4, PutOptions{})
				s.Close()
				if status >= 307 && !stream && to == "/elsewhere" {
					if err != nil || followed != 1 {
						t.Errorf("%d on the same origin: followed %d times, error %v", status, followed, err)
					}
					continue
				}
				if StatusOf(err) != status || !Redirected(err) || followed != 0 {
					t.Errorf("%d to %s, stream %v: followed %d times, error %v", status, to, stream, followed, err)
				} else if strings.Contains(err.Error(), "secret-path") || !strings.Contains(err.Error(), "MIRABASE_API_URL") {
					t.Errorf("message = %q", err)
				}
			}
		}
	}
	if reached != 0 {
		t.Errorf("%d writes went to the other address", reached)
	}
}

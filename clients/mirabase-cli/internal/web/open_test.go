package web

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
)

// bareGet is a GET with the right Host and nothing else, as any program on this machine can send it.
func bareGet(srv *Server, target string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, target, nil)
	req.Host = testAddr
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec
}

func TestPagesAreServedOnlyToTheBrowserThatOpenedTheLink(t *testing.T) {
	for name, srv := range map[string]*Server{
		"console": newConsoleServer(t, api.New("http://127.0.0.1:4010", "mb_live_secret_token_123456")),
		"classic": newTestServer(t, api.New("http://127.0.0.1:4010", "mb_live_secret_token_123456")),
	} {
		for _, target := range []string{"/", "/files", "/index.html"} {
			rec := bareGet(srv, target)
			if rec.Code == http.StatusOK || strings.Contains(rec.Body.String(), srv.token) {
				t.Errorf("%s: GET %s without the link: status=%d, and the page's token in the answer: %v", name, target, rec.Code, strings.Contains(rec.Body.String(), srv.token))
			}
		}
	}
}

// A program that has neither the link nor the cookie gets the sentence that says where the link is, never the token.
func TestAPageWithoutTheLinkSaysWhereTheLinkIs(t *testing.T) {
	srv := newConsoleServer(t, api.New("http://127.0.0.1:4010", ""))
	wrong := *srv.opener.cookie()
	wrong.Value = strings.Repeat("0", len(wrong.Value))
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"no cookie":      bareGet(srv, "/files"),
		"a wrong cookie": bareGet(srv, "/files", &wrong),
	} {
		if rec.Code != http.StatusForbidden || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/plain") || !strings.Contains(rec.Body.String(), "Open the link that mirabase web printed") {
			t.Errorf("%s: status=%d type=%q body=%q", name, rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
		}
	}
}

// The browser keeps the cookie for the name in the link, so a bookmark of localhost needs to hear which address to use.
func TestAnotherNameForThisMachineIsToldTheAddressOfTheLink(t *testing.T) {
	srv := newConsoleServer(t, api.New("http://127.0.0.1:4010", ""))
	_, port, _ := net.SplitHostPort(testAddr)
	for host, told := range map[string]bool{"localhost:" + port: true, testAddr: false} {
		req := httptest.NewRequest(http.MethodGet, "/files", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden || strings.Contains(rec.Body.String(), "go to http://"+testAddr) != told {
			t.Errorf("%s: status=%d body=%q", host, rec.Code, rec.Body.String())
		}
	}
}

func TestTheLinkWorksOnceAndTheBrowserKeepsTheConsole(t *testing.T) {
	srv := newConsoleServer(t, api.New("http://127.0.0.1:4010", ""))
	link := srv.OpenPath()

	// What is not the link opens nothing and leaves the link as it is: a guess, a look at it without opening it (HEAD),
	// a page of another site that points to it, and a foreign name as Host.
	for _, target := range []string{"/open/", "/open/" + strings.Repeat("0", 32), link + "0", link + "/x"} {
		if rec := bareGet(srv, target); rec.Code < 400 || rec.Header().Get("Set-Cookie") != "" {
			t.Fatalf("GET %s: status=%d Set-Cookie=%q", target, rec.Code, rec.Header().Get("Set-Cookie"))
		}
	}
	noCookie := func(edit func(*http.Request)) func(*http.Request) {
		return func(r *http.Request) {
			r.Header.Del("Cookie")
			edit(r)
		}
	}
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"HEAD":         request(srv, http.MethodHead, link, "", noCookie(func(*http.Request) {})),
		"another site": request(srv, http.MethodGet, link, "", noCookie(func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") })),
		"another Host": request(srv, http.MethodGet, link, "", noCookie(func(r *http.Request) { r.Host = "attacker.example:4011" })),
	} {
		if rec.Code < 400 || rec.Header().Get("Set-Cookie") != "" {
			t.Fatalf("%s: status=%d Set-Cookie=%q", name, rec.Code, rec.Header().Get("Set-Cookie"))
		}
	}

	rec := bareGet(srv, link)
	if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/" {
		t.Fatalf("GET the link: status=%d Location=%q", rec.Code, rec.Header().Get("Location"))
	}
	cookies := rec.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("the link set %d cookies, want 1", len(cookies))
	}
	c := cookies[0]
	if !c.HttpOnly || c.SameSite != http.SameSiteStrictMode || c.Path != "/" || c.Domain != "" || c.MaxAge != 0 || !c.Expires.IsZero() || c.Name != "mirabase_web_4011" {
		t.Fatalf("cookie = %s", rec.Header().Get("Set-Cookie"))
	}
	if strings.Contains(link, c.Value) || c.Value == srv.token {
		t.Fatal("the cookie, the link and the page's token must be three values")
	}

	// A reload, a second tab, and the link once more (from the browser's history) in the browser that opened it.
	for _, target := range []string{"/", "/", "/memory"} {
		if rec := bareGet(srv, target, c); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), srv.token) {
			t.Fatalf("GET %s with the cookie: status=%d", target, rec.Code)
		}
	}
	if rec := bareGet(srv, link, c); rec.Code != http.StatusSeeOther {
		t.Fatalf("the used link in the same browser: status=%d, want 303", rec.Code)
	}

	// Anywhere else it is used up, and the answer says what to do.
	rec = bareGet(srv, link)
	if rec.Code != http.StatusForbidden || rec.Header().Get("Set-Cookie") != "" || !strings.Contains(rec.Body.String(), "it was used already") || !strings.Contains(rec.Body.String(), "start it again") {
		t.Fatalf("the used link: status=%d Set-Cookie=%q body=%q", rec.Code, rec.Header().Get("Set-Cookie"), rec.Body.String())
	}
	if rec := bareGet(srv, srv.OpenPath()); rec.Code < 400 {
		t.Fatalf("after its use the link's path opens the console again: status=%d", rec.Code)
	}
}

// Two requests with the link at the same time: one browser gets the console.
func TestTheLinkOpensOneBrowserWhenTwoComeAtOnce(t *testing.T) {
	srv := newConsoleServer(t, api.New("http://127.0.0.1:4010", ""))
	link := srv.OpenPath()
	codes := make(chan int, 20)
	for range cap(codes) {
		go func() { codes <- bareGet(srv, link).Code }()
	}
	opened := 0
	for range cap(codes) {
		if <-codes == http.StatusSeeOther {
			opened++
		}
	}
	if opened != 1 {
		t.Fatalf("%d of %d requests opened the console, want 1", opened, cap(codes))
	}
}

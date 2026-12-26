package web

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"net/http"
	"strings"
	"sync"
)

// openPrefix is the path of the one-time link: /open/<secret>.
const openPrefix = "/open/"

// Texts a person reads in the browser when a page is not served to them.
const (
	openFirstText = "This browser has not opened the console of this mirabase web yet.\n\n" +
		"Open the link that mirabase web printed in its terminal (http://127.0.0.1:.../open/...). It works once; after that this browser can open every page of the console until mirabase web stops.\n" +
		"If the link was used already, stop mirabase web with Ctrl-C and start it again: it prints a new one.\n"
	// openNameText is for a browser that asked under another name than the one in the link: it keeps the cookie by name.
	openNameText = "\nThe link is for http://%[1]s. If this browser opened it already, go to http://%[1]s: under another name, such as localhost, the browser is not recognized.\n"
	openUsedText = "This link does not open the console: it was used already, or it is from an earlier start of mirabase web.\n\n" +
		"The browser that used it still has the console, at the same address without /open/...\n" +
		"To open the console in this browser, stop mirabase web with Ctrl-C and start it again: it prints a new link. Do the same if you did not open the link yourself.\n"
)

// opener decides which browser gets the pages: the one that opened the link this process printed. The link's secret
// works once and is exchanged for a cookie, so that a reload and a second tab need no link, and the address of the page
// holds no secret.
type opener struct {
	cookieName string
	session    string

	mu     sync.Mutex
	secret string // empty once used
}

func newOpener(port string) (*opener, error) {
	raw := make([]byte, 48)
	if _, err := rand.Read(raw); err != nil {
		return nil, fmt.Errorf("make the link to the dashboard: %w", err)
	}
	return &opener{
		// Cookies do not tell ports apart, so the name does: two `mirabase web` on one machine keep one each.
		cookieName: "mirabase_web_" + port,
		secret:     hex.EncodeToString(raw[:16]),
		session:    hex.EncodeToString(raw[16:]),
	}, nil
}

// OpenPath is the path of the link to print and open. It works once.
func (s *Server) OpenPath() string {
	s.opener.mu.Lock()
	defer s.opener.mu.Unlock()
	return openPrefix + s.opener.secret
}

// cookie is what the browser that opened the link is known by. It ends with the browser's session, no script can read
// it, and no other site can make the browser send it.
func (o *opener) cookie() *http.Cookie {
	return &http.Cookie{Name: o.cookieName, Value: o.session, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode}
}

// use reports whether secret is the link's, and makes this the only time it is. Another value leaves the link as it is.
func (o *opener) use(secret string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.secret == "" || subtle.ConstantTimeCompare([]byte(secret), []byte(o.secret)) != 1 {
		return false
	}
	o.secret = ""
	return true
}

func (o *opener) opened(r *http.Request) bool {
	for _, c := range r.CookiesNamed(o.cookieName) {
		if subtle.ConstantTimeCompare([]byte(c.Value), []byte(o.session)) == 1 {
			return true
		}
	}
	return false
}

// mayReadPage reports whether the request may have a page, which carries the token, and answers it when it may not.
func (s *Server) mayReadPage(w http.ResponseWriter, r *http.Request) bool {
	if s.opener.opened(r) {
		return true
	}
	text := openFirstText
	if !strings.EqualFold(r.Host, s.listenAddr) {
		text += fmt.Sprintf(openNameText, s.listenAddr)
	}
	writeText(w, http.StatusForbidden, text)
	return false
}

// handleOpen exchanges the link for the cookie and goes on to the console.
func (s *Server) handleOpen(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		// A HEAD request looks at the link without opening it, so it must not use it up.
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if !s.opener.opened(r) {
		if !s.opener.use(strings.TrimPrefix(r.URL.Path, openPrefix)) {
			writeText(w, http.StatusForbidden, openUsedText)
			return
		}
		http.SetCookie(w, s.opener.cookie())
	}
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func writeText(w http.ResponseWriter, status int, text string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(text))
}

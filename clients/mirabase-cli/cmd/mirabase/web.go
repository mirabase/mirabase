package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/web"
)

const webUsage = `Usage: mirabase web [--addr 127.0.0.1:4011] [--open]

Start a dashboard in the browser for the server at MIRABASE_API_URL: the processing queue and usage, agent hosts and
keys, Spaces and files, and a page to try retrieval. It listens on this machine only and has no sign-in, so --addr
takes a loopback address and nothing else. The key from MIRABASE_API_KEY stays in this process's memory: it is sent to
the server, never to the browser, and never written to disk. Without a key the dashboard still starts and shows the
agent hosts. Stop it with Ctrl-C.`

func cmdWeb(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("web", flag.ContinueOnError)
	setUsage(fs, webUsage)
	addr := fs.String("addr", "127.0.0.1:4011", "loopback address to listen on")
	openBrowser := fs.Bool("open", false, "open the dashboard in the default browser")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return usageError{err}
	}
	if fs.NArg() > 0 {
		return usageError{fmt.Errorf("unexpected argument %q", fs.Arg(0))}
	}
	if err := web.ValidateListenAddr(*addr); err != nil {
		return usageError{err}
	}

	client, err := api.NewOptionalFromEnv()
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		return err
	}
	wd, _ := os.Getwd()
	// The server checks the address the listener really has: localhost is resolved by the system, not by us.
	srv, err := web.NewServer(web.Options{
		Client:     client,
		WorkDir:    wd,
		Version:    version,
		ListenAddr: ln.Addr().String(),
	})
	if err != nil {
		ln.Close()
		return err
	}
	dashboardURL := "http://" + ln.Addr().String()
	fmt.Printf("Mirabase dashboard: %s (this machine only; stop it with Ctrl-C)\n", dashboardURL)
	if !client.HasKey() {
		fmt.Println("MIRABASE_API_KEY is not set in this shell: the dashboard shows the agent hosts, and the rest once a key is entered on its Overview page.")
	}

	httpSrv := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		// A request body is at most one file of 16 MiB from this machine's own browser.
		ReadTimeout: 60 * time.Second,
		IdleTimeout: 2 * time.Minute,
		// No WriteTimeout: an answer can take longer than a minute, and a streamed one stays open while it is written.
		MaxHeaderBytes: 64 << 10,
	}
	errCh := make(chan error, 1)
	go func() {
		err := httpSrv.Serve(ln)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		errCh <- err
	}()
	// The listener is already accepting connections, so the page loads on the first try.
	if *openBrowser {
		if err := openURLInBrowser(dashboardURL); err != nil {
			fmt.Printf("The browser could not be opened (%v); open the address above yourself.\n", err)
		}
	}

	select {
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := httpSrv.Shutdown(shutCtx); err != nil {
			// A request still running (a long answer) does not keep the process alive.
			_ = httpSrv.Close()
		}
		return <-errCh
	case err := <-errCh:
		return err
	}
}

func openURLInBrowser(rawURL string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", rawURL).Start()
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", rawURL).Start()
	default:
		return exec.Command("xdg-open", rawURL).Start()
	}
}

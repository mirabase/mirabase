package main

import (
	"runtime/debug"
	"testing"
)

func TestModuleVersion(t *testing.T) {
	fromCache := &debug.BuildInfo{Main: debug.Module{Path: "example/mirabase-cli", Version: "v0.11.0"}}
	inCheckout := &debug.BuildInfo{
		Main:     debug.Module{Path: "example/mirabase-cli", Version: "v0.11.1-0.20261208000000-0123456789ab+dirty"},
		Settings: []debug.BuildSetting{{Key: "vcs", Value: "git"}, {Key: "vcs.modified", Value: "true"}},
	}
	cases := []struct {
		name    string
		current string
		info    *debug.BuildInfo
		ok      bool
		want    string
		wantOK  bool
	}{
		{"go install from the module cache", "dev", fromCache, true, "0.11.0", true},
		{"a pseudo-version names its commit", "dev", &debug.BuildInfo{Main: debug.Module{Version: "v0.0.0-20261208000000-0123456789ab"}}, true, "0.0.0-20261208000000-0123456789ab", true},
		{"a release build keeps its own version", "0.11.0", fromCache, true, "", false},
		{"a build in a checkout stays dev", "dev", inCheckout, true, "", false},
		{"go run reports (devel)", "dev", &debug.BuildInfo{Main: debug.Module{Version: "(devel)"}}, true, "", false},
		{"no build info", "dev", nil, false, "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, ok := moduleVersion(c.current, c.info, c.ok)
			if got != c.want || ok != c.wantOK {
				t.Fatalf("moduleVersion = %q, %v; want %q, %v", got, ok, c.want, c.wantOK)
			}
		})
	}
}

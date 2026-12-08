package main

import (
	"runtime/debug"
	"strings"
)

// moduleVersion is the version to report when no release build set one: the module version that go install wrote
// into a binary it built from the module cache (go install …/cmd/mirabase@v0.11.0 reports 0.11.0). ok is false when
// the version was set at build time, or when there is no module version to use.
//
// Since Go 1.24 a go build in a checkout also gets a module version, made up from the nearest tag and marked +dirty
// for uncommitted changes. That is not a release, so a build that recorded version-control settings, as builds in a
// checkout do and builds from the module cache never do, keeps reporting dev.
func moduleVersion(current string, info *debug.BuildInfo, ok bool) (string, bool) {
	if current != "dev" || !ok || info == nil {
		return "", false
	}
	v := info.Main.Version
	if v == "" || v == "(devel)" {
		return "", false
	}
	for _, s := range info.Settings {
		if strings.HasPrefix(s.Key, "vcs") {
			return "", false
		}
	}
	return strings.TrimPrefix(v, "v"), true
}

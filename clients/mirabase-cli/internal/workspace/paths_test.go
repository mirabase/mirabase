package workspace

import "testing"

func TestAcceptPath(t *testing.T) {
	for _, p := range []string{"/a", "/a/b.md", "/a/..b", "/.gitignore", "/a/.mirabase", "/a b/ü.md", `/a\b`} {
		if !acceptPath(p) {
			t.Errorf("%q is a path of the branch", p)
		}
	}
	for _, p := range []string{"", "/", "a", "..", "/..", "/../a", "/a/..", "/a/../../b", "/a/./b", "/a//b", "//a", "/a/",
		"/.mirabase", "/.mirabase/memory", "/.MIRABASE/memory", "/.\uff2dirabase"} {
		if acceptPath(p) {
			t.Errorf("%q must not reach the disk", p)
		}
	}
}

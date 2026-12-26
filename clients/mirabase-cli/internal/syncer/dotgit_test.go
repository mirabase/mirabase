package syncer_test

import (
	"path/filepath"
	"strings"
	"testing"
)

// Nothing from the branch reaches the Git directory of the synced folder, whatever way its name is written (.GIT and .git
// are the same directory on macOS, ".git." and .git on a FAT volume) and whatever the synced rules file says. A .git file
// or link counts too: it points git at another directory, which could come from the branch.
func TestGitDirectoryStaysLocal(t *testing.T) {
	for _, rules := range []string{"", "!.git/\n!.git\n!.GIT/\n"} {
		for _, repo := range []bool{true, false} {
			eachMode(t, func(t *testing.T, restart bool) {
				r := newRig(t)
				var own []string
				if repo {
					write(t, filepath.Join(r.dir, ".git", "HEAD"), "ref: refs/heads/main\n")
					write(t, filepath.Join(r.dir, ".git", "hooks", "post-commit"), "mine\n")
					own = []string{".git/", ".git/HEAD: ref: refs/heads/main", ".git/hooks/", ".git/hooks/post-commit: mine"}
				}
				if rules != "" {
					r.putRemote(t, "/.mirabaseignore", rules)
					write(t, filepath.Join(r.dir, ".mirabaseignore"), rules)
				}
				r.putRemote(t, "/a.md", "a\n")
				r.putRemote(t, "/.GIT/hooks/pre-commit", "theirs\n")
				r.putRemote(t, "/.GIT/config", "theirs\n")
				r.putRemote(t, "/.git./config", "theirs\n")
				r.putRemote(t, "/sub/.\uff47it/config", "theirs\n") // a full-width g
				r.linkRemote(t, "/linked/.git", "../sub")
				r.putRemote(t, "/pointer/.Git", "gitdir: ../sub\n")
				c := r.client(t, restart)
				c.next(t)
				local := append([]string{"a.md: a", "linked/", "pointer/", "sub/"}, own...)
				if rules != "" {
					local = append(local, ".mirabaseignore: "+strings.TrimSpace(rules))
				}
				want(t, "local", listing(t, r.dir), local...)
				// The branch keeps what it had.
				if got, _ := r.remote(t, "/.GIT/hooks/pre-commit"); got != "theirs\n" {
					t.Errorf("the branch's file = %q", got)
				}
				if _, ok := r.remote(t, "/.git/HEAD"); ok {
					t.Error("the local .git was uploaded")
				}
			})
		}
	}
}

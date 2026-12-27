package workspace_test

import (
	"context"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
)

// A drain that ends before the folder could be looked at does not know that nothing is left.
func TestDrainSaysWhenTheRescanDidNotEnd(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	w.Rescan = func(ctx context.Context, _ []*journal.Op) error { <-ctx.Done(); return ctx.Err() }
	if res := w.Drain(ctx, false); !res.TimedOut {
		t.Errorf("%+v", res)
	}
}

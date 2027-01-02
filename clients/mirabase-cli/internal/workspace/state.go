package workspace

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"syscall"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
)

// Meta describes a workspace. It never contains the API key.
type Meta struct {
	ID string `json:"id"`
	// Instance is the random id of this state directory, used in idempotency keys. ID cannot serve: it is derived from
	// the path alone, so the same directory name on two machines yields the same ID, both sequences start at 1, and one
	// machine's writes would be taken for replays of the other's.
	Instance string `json:"instance"`
	Dir      string `json:"dir"`
	Space    string `json:"space"`
	// Branch is the id or name the branch was given by, or its id. BranchID is its id, empty in a file written before
	// the CLI kept it. A name can later belong to another branch.
	Branch   string `json:"branch"`
	BranchID string `json:"branch_id,omitempty"`
	// MergedID is the id of the last branch that sync --merge merged from here.
	MergedID string `json:"merged_id,omitempty"`
	APIURL   string `json:"api_url"`
	// Mode is sync or mount, whichever used the directory last.
	Mode    string `json:"mode"`
	Created string `json:"created_at"`
}

// StateRoot returns the root directory of all workspace state.
func StateRoot() (string, error) {
	if d := os.Getenv("MIRABASE_STATE_DIR"); d != "" {
		return d, nil
	}
	if d := os.Getenv("XDG_STATE_HOME"); d != "" {
		return filepath.Join(d, "mirabase"), nil
	}
	h, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(h, ".local", "state", "mirabase"), nil
}

// StateID is derived from the directory, Space and API URL, so that remounting the same place resumes its journal.
func StateID(dir, space, api string) string {
	h := sha256.Sum256([]byte(dir + "\x00" + space + "\x00" + api))
	return hex.EncodeToString(h[:8])
}

// NewInstance returns a new random instance id.
func NewInstance() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

// StateDir returns the state directory of one workspace.
func StateDir(root, id string) string { return filepath.Join(root, id) }

// LoadMeta reads the workspace description.
func LoadMeta(stateDir string) (*Meta, error) {
	b, err := os.ReadFile(filepath.Join(stateDir, "meta.json"))
	if err != nil {
		return nil, err
	}
	var m Meta
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	return &m, nil
}

// SaveMeta writes the workspace description.
func SaveMeta(stateDir string, m *Meta) error {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return err
	}
	if m.Created == "" {
		m.Created = time.Now().UTC().Format(time.RFC3339)
	}
	b, _ := json.MarshalIndent(m, "", "  ")
	return atomicWrite(filepath.Join(stateDir, "meta.json"), b)
}

// ListStates lists every workspace on this machine.
func ListStates(root string) ([]string, error) {
	ents, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range ents {
		if e.IsDir() {
			if _, err := os.Stat(filepath.Join(root, e.Name(), "meta.json")); err == nil {
				out = append(out, filepath.Join(root, e.Name()))
			}
		}
	}
	sort.Strings(out)
	return out, nil
}

func atomicWrite(p string, b []byte) error {
	tmp := p + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	f.Close()
	return os.Rename(tmp, p)
}

// ErrBusy means another process holds this workspace.
var ErrBusy = errors.New("workspace is in use by another process")

type lockFile struct{ f *os.File }

// Lock holds the state directory of a workspace until release is called, for a change to it before Open. It returns
// ErrBusy while another process has the workspace open.
func Lock(stateDir string) (release func(), err error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	l, err := acquireLock(stateDir)
	if err != nil {
		return nil, err
	}
	return l.release, nil
}

func acquireLock(stateDir string) (*lockFile, error) {
	f, err := os.OpenFile(filepath.Join(stateDir, "lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrBusy
		}
		return nil, err
	}
	return &lockFile{f: f}, nil
}

func (l *lockFile) release() {
	if l != nil && l.f != nil {
		syscall.Flock(int(l.f.Fd()), syscall.LOCK_UN)
		l.f.Close()
	}
}

// Overwrite records that content written here was overwritten by another machine.
type Overwrite struct {
	Path    string `json:"path"`
	OwnETag string `json:"own_etag"`
	OwnSHA  string `json:"own_sha256,omitempty"`
	By      string `json:"by_etag,omitempty"`
	Op      string `json:"op"`
	Seq     int64  `json:"seq"`
	At      string `json:"at"`
}

// ownRecord is a path this machine wrote recently.
type ownRecord struct {
	ETags     []string `json:"etags"`
	SHA       string   `json:"sha256,omitempty"`
	Confirmed bool     `json:"confirmed"`
	// Seq is the journal number of the last write here that the server accepted.
	Seq uint64 `json:"seq,omitempty"`
	At  int64  `json:"at"`
}

const maxOwnETags = 16

func (o *ownRecord) add(etag, sha string) {
	o.ETags = append(o.ETags, etag)
	if len(o.ETags) > maxOwnETags {
		o.ETags = o.ETags[len(o.ETags)-maxOwnETags:]
	}
	o.SHA = sha
	o.At = time.Now().Unix()
}

func (o *ownRecord) has(etag string) bool {
	for _, e := range o.ETags {
		if e == etag {
			return true
		}
	}
	return false
}

// persisted is the state kept across processes.
type persisted struct {
	Cursor string                `json:"cursor"`
	Own    map[string]*ownRecord `json:"own"`
}

func loadPersisted(stateDir string) *persisted {
	p := &persisted{Own: map[string]*ownRecord{}}
	b, err := os.ReadFile(filepath.Join(stateDir, "state.json"))
	if err == nil {
		_ = json.Unmarshal(b, p)
	}
	if p.Own == nil {
		p.Own = map[string]*ownRecord{}
	}
	return p
}

// DropPending forgets the writes that wait for the branch of the state directory. The journal's numbers go on.
func DropPending(stateDir string) error {
	lock, err := acquireLock(stateDir)
	if err != nil {
		return err
	}
	defer lock.release()
	return DropPendingLocked(stateDir)
}

// DropPendingLocked is DropPending for a caller that holds the state directory with Lock.
func DropPendingLocked(stateDir string) error {
	j, pending, err := journal.Open(filepath.Join(stateDir, "journal"))
	if err != nil {
		return err
	}
	defer j.Close()
	for _, op := range pending {
		if err := j.Cancel(op.Seq); err != nil {
			return err
		}
	}
	return nil
}

// ResetBranchState forgets what the state directory holds about the previous branch when the directory moves to
// another one. The numbers and hashes of the accepted writes stay: they tell sync which local files that branch has.
func ResetBranchState(stateDir string) error {
	p := loadPersisted(stateDir)
	p.Cursor = ""
	for k, rec := range p.Own {
		p.Own[k] = &ownRecord{SHA: rec.SHA, Seq: rec.Seq, At: rec.At}
	}
	return savePersisted(stateDir, p)
}

func savePersisted(stateDir string, p *persisted) error {
	b, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return atomicWrite(filepath.Join(stateDir, "state.json"), b)
}

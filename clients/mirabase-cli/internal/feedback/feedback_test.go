package feedback

import (
	"net/url"
	"os"
	"regexp"
	"strings"
	"testing"
)

func setupOf(t *testing.T, link string) string {
	t.Helper()
	u, err := url.Parse(link)
	if err != nil {
		t.Fatal(err)
	}
	if u.Host != "github.com" || u.Path != "/mirabase/mirabase/issues/new" || u.Query().Get("template") != formFile {
		t.Fatalf("link %s is not the form", link)
	}
	for k := range u.Query() {
		if k != "template" && k != formField {
			t.Fatalf("link %s fills in %s", link, k)
		}
	}
	return u.Query().Get(formField)
}

func TestLinkHoldsTheFactsGiven(t *testing.T) {
	if got := setupOf(t, Link("CLI 0.12.1", "", "linux/amd64")); got != "CLI 0.12.1, linux/amd64" {
		t.Fatalf("setup is %q", got)
	}
	if got := setupOf(t, Link()); got != "" {
		t.Fatalf("setup is %q, want none", got)
	}
}

// The form the released binaries link to exists and has the field they fill in.
func TestTheFormHasTheField(t *testing.T) {
	form, err := os.ReadFile("../../../../.github/ISSUE_TEMPLATE/" + formFile)
	if os.IsNotExist(err) {
		t.Skip("the form is not there: the test runs outside the repository")
	}
	if err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile(`(?m)^    id: ` + formField + `$`).Match(form) {
		t.Fatalf("%s has no field %s", formFile, formField)
	}
}

func TestValuesThatAreNotWhatTheySayAreDropped(t *testing.T) {
	for _, v := range []string{"", "0.12.1 for Lin", "http://10.0.0.5:4010", "/plan.md", strings.Repeat("1", 41)} {
		if got := Version(v); got != "" {
			t.Errorf("Version(%q) = %q", v, got)
		}
	}
	for _, c := range []string{"", "Lin Wei", "plan.md", "mb_live_abc123", "10.0.0.5", "a8f5f167f44f4964e6c998dee827110c"} {
		if got := Code(c); got != "" {
			t.Errorf("Code(%q) = %q", c, got)
		}
	}
	if Version("0.12.1-rc.1") == "" || Code("operation_in_progress") == "" {
		t.Error("a real version or code was dropped")
	}
}

// What a log can hold that is somebody's: keys, addresses, file names and the text of memories, in fields with known and
// unknown names, in messages and stacks, and in lines that are not the engine's.
const privateLog = `engine-1  | {"level":"error","time":"2026-12-27T08:00:00.000Z","service":"mirabase-engine","pid":7,"event":"job.failed","request_id":"req_0123456789abcdef","tenant":"ten_lin","job_id":"job_1","entry_id":"ent_salary","stage":"parse","error_code":"unsupported_input","reason":"Lin is allergic to nuts","err_name":"PermanentProcessingError","err_message":"cannot read salary-2026.xlsx","err_digest":"0a1b2c3d","err_stack":"PermanentProcessingError: cannot read salary-2026.xlsx\n    at parse (file:///app/dist/ingest/stage-parse.js:12:34)\n    at /home/lin/secret/run.js:1:2","attempts":3}
engine-1  | {"level":"info","time":"2026-12-27T08:00:01.000Z","service":"mirabase-engine","event":"http.request","route":"PUT /v2/files/:path","status":500,"duration_ms":12,"error_kind":"TypeError","client":"lin-laptop","new_field":"Lin moved to Porto"}
engine-1  | {"level":"info","time":"2026-12-27T08:00:02.000Z","service":"mirabase-engine","event":"http.request","route":"GET /v2/files/salary-2026.xlsx","status":200}
engine-1  | {"level":"error","time":"2026-12-27T08:00:03.000Z","service":"mirabase-engine","event":"http.request","route":"GET /v2/files/salary-2026.xlsx","status":503,"error_code":"mb_live_abcdef123456","request_id":"Lin-Wei","err_name":"at 10.0.0.5","err_digest":"Lin","stage":"lin@example.com"}
engine-1  | {"level":"error","time":"2026-12-27T08:00:04.000Z","service":"other","event":"job.failed","stage":"lin"}
[2026-12-27 08:00:05.000] connect ECONNREFUSED 10.0.0.5:5432 for lin@example.com
Authorization: Bearer mb_live_abcdef123456
`

func TestProblemsKeepsNothingPrivate(t *testing.T) {
	got, err := Problems(strings.NewReader(privateLog))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"2026-12-27T08:00:00.000Z error job.failed stage=parse code=unsupported_input error=PermanentProcessingError attempts=3 request=req_0123456789abcdef at dist/ingest/stage-parse.js:12:34",
		"2026-12-27T08:00:01.000Z info http.request PUT /v2/files/:path status=500 kind=TypeError ms=12",
		"2026-12-27T08:00:03.000Z error http.request status=503",
	}
	if strings.Join(got.Lines, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got\n%s\nwant\n%s", strings.Join(got.Lines, "\n"), strings.Join(want, "\n"))
	}
	if got.Found != 3 || got.Read != 7 || got.Other != 3 {
		t.Fatalf("found %d of %d lines, %d in another format; want 3 of 7, 3", got.Found, got.Read, got.Other)
	}
	for _, private := range []string{"Lin", "lin", "salary", "mb_live", "10.0.0.5", "nuts", "Porto", "example.com"} {
		if strings.Contains(strings.Join(got.Lines, "\n"), private) {
			t.Errorf("%q is in the output", private)
		}
	}
}

func TestProblemsKeepsTheLatestAndSurvivesLongLines(t *testing.T) {
	line := `{"level":"warn","time":"2026-12-27T08:00:00Z","service":"mirabase-engine","event":"a.b","attempts":%}` + "\n"
	var b strings.Builder
	b.WriteString(`{"level":"error","text":"` + strings.Repeat("x", 3<<20) + "\"}\n")
	for i := range maxProblems + 5 {
		b.WriteString(strings.Replace(line, "%", string(rune('0'+i%10)), 1))
	}
	got, err := Problems(strings.NewReader(strings.TrimSuffix(b.String(), "\n")))
	if err != nil {
		t.Fatal(err)
	}
	if got.Found != maxProblems+5 || len(got.Lines) != maxProblems || got.Read != maxProblems+6 {
		t.Fatalf("found %d, kept %d, read %d", got.Found, len(got.Lines), got.Read)
	}
	if !strings.HasSuffix(got.Lines[len(got.Lines)-1], "attempts=4") {
		t.Fatalf("the last line is %q", got.Lines[len(got.Lines)-1])
	}
	if want := "Log: 35 problems in 36 lines, the latest 30 shown, 1 in another format left out"; got.Summary() != want {
		t.Fatalf("summary %q, want %q", got.Summary(), want)
	}
}

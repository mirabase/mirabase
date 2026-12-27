package termsafe

import (
	"encoding/json"
	"testing"
)

func TestLineAndText(t *testing.T) {
	for _, tc := range []struct{ in, line, text string }{
		{"plain 中文 é 👩\u200d💻", "plain 中文 é 👩\u200d💻", "plain 中文 é 👩\u200d💻"},
		{"a\nb\tc", "a b c", "a\nb\tc"},
		{"\x1b[2J\x1b]52;c;aGk=\x07x", " [2J ]52;c;aGk= x", " [2J ]52;c;aGk= x"},
		{"done\rmirabase: ok\x08\x7f", "done mirabase: ok  ", "done mirabase: ok  "},
		{"c1 \u009b31m \u009d0;t\u009c", "c1  31m  0;t ", "c1  31m  0;t "},
		{"\u202egpj.exe\u2066\u2028", " gpj.exe  ", " gpj.exe  "},
		{"raw \x9b31m", "raw \ufffd31m", "raw \ufffd31m"},
	} {
		if got := Line(tc.in); got != tc.line {
			t.Errorf("Line(%q) = %q, want %q", tc.in, got, tc.line)
		}
		if got := Text(tc.in); got != tc.text {
			t.Errorf("Text(%q) = %q, want %q", tc.in, got, tc.text)
		}
	}
}

func TestJSONKeepsTheMeaning(t *testing.T) {
	const value = "中文 \u009b31m \u202e \u2028 \x7f \U000e0041 👩\u200d💻 \x1b[0m"
	doc := []byte(`{"a":"中文 ` + "\u009b31m \u202e \u2028 \x7f \U000e0041 👩\u200d💻" + ` \u001b[0m"}`)
	safe := JSON(doc)
	for _, r := range string(safe) {
		if r != ' ' && unsafeRune(r) || r == 0xe0041 || r == 0x200d {
			t.Fatalf("%U is still in %s", r, safe)
		}
	}
	var got map[string]string
	if err := json.Unmarshal(safe, &got); err != nil || got["a"] != value {
		t.Fatalf("%v: %q, want %q", err, got["a"], value)
	}
}

// Package termsafe prepares text that came from the server for a terminal: control characters in it are shown as spaces
// or escapes, and do not act on the terminal.
package termsafe

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// unsafeRune reports whether r can act on a terminal instead of being shown: the C0 and C1 controls, DEL, the Unicode
// line and paragraph separators, and the direction overrides and isolates, which reorder what follows them.
func unsafeRune(r rune) bool {
	return r < 0x20 || r >= 0x7f && r < 0xa0 || r == '\u2028' || r == '\u2029' ||
		r >= '\u202a' && r <= '\u202e' || r >= '\u2066' && r <= '\u2069'
}

// Line returns s on one line: every unsafe character becomes a space, and invalid UTF-8 becomes U+FFFD.
func Line(s string) string {
	return strings.Map(func(r rune) rune {
		if unsafeRune(r) {
			return ' '
		}
		return r
	}, s)
}

// Text is Line for text with several lines: line feeds and tabs stay. It looks at one character at a time, so a text
// that arrives in pieces can be passed through it piece by piece.
func Text(s string) string {
	return strings.Map(func(r rune) rune {
		if r != '\n' && r != '\t' && unsafeRune(r) {
			return ' '
		}
		return r
	}, s)
}

// JSON returns a JSON document with the control and formatting characters that JSON allows unescaped written as \u
// escapes. They can only occur inside strings, so the document means the same.
func JSON(doc []byte) []byte {
	out := make([]byte, 0, len(doc))
	for len(doc) > 0 {
		r, size := utf8.DecodeRune(doc)
		doc = doc[size:]
		switch {
		case r < 0x7f:
			out = append(out, byte(r))
		case unsafeRune(r) || unicode.Is(unicode.Cf, r):
			if hi, lo := utf16.EncodeRune(r); hi != unicode.ReplacementChar {
				out = fmt.Appendf(out, `\u%04x\u%04x`, hi, lo)
			} else {
				out = fmt.Appendf(out, `\u%04x`, r)
			}
		default:
			out = utf8.AppendRune(out, r)
		}
	}
	return out
}

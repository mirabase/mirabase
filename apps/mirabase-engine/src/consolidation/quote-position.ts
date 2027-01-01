const digit = (code: number) => code >= 48 && code <= 57

/** A split inside a number leaves a fragment that cannot be part of any complete match. */
export function quoteWindow(content: string, span: { readonly start: number; readonly end: number }) {
  let { start, end } = span
  if (digit(content.charCodeAt(start - 1))) {
    while (start < end && digit(content.charCodeAt(start))) start++
  }
  if (digit(content.charCodeAt(end))) {
    while (end > start && digit(content.charCodeAt(end - 1))) end--
  }
  return { start, end }
}

/** Match the same ASCII digit boundaries as sourceQuotePositionSql. */
export function quoteIndex(text: string, quote: string, wholeNumbers: boolean, from = 0): number {
  let at = text.indexOf(quote, from)
  if (!wholeNumbers || at < 0) return at
  const left = digit(quote.charCodeAt(0))
  const right = digit(quote.charCodeAt(quote.length - 1))
  while (at >= 0) {
    const insideLeft = left && digit(text.charCodeAt(at - 1))
    const insideRight = right && digit(text.charCodeAt(at + quote.length))
    if (!insideLeft && !insideRight) return at
    // If the quote starts with a digit, no later start in this same run can be valid.
    at++
    while (left && digit(text.charCodeAt(at))) at++
    at = text.indexOf(quote, at)
  }
  return -1
}

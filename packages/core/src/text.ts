/**
 * Text normalisation used for evidence matching.
 *
 * "Verbatim" is interpreted as: the same characters in the same order, ignoring
 * differences that PDF text extraction (not the author) introduces:
 *   - runs of whitespace / line breaks collapse to a single space
 *   - Unicode compatibility forms (NFKC: ligatures like "ﬁ", full-width digits, NBSP)
 *   - typographic quotes and dashes fold to their ASCII forms
 *   - soft hyphens are dropped
 * Matching stays case-sensitive and punctuation-sensitive: a quote that differs in
 * wording, digits or casing is NOT verbatim.
 *
 * Every function here is pure; the same normaliser is used for validating evidence
 * against version N and for checking whether version N's evidence survives in N+1.
 */

const CHAR_FOLDS: Record<string, string> = {
  "‘": "'", "’": "'", "‚": "'", "‛": "'", "′": "'",
  "“": '"', "”": '"', "„": '"', "‟": '"', "″": '"',
  "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "―": "-", "−": "-",
  "­": "", // soft hyphen
  "​": "", "﻿": "", // zero-width space, BOM
};

const WS = /\s/u;

export interface NormalizedText {
  /** Normalised text. */
  text: string;
  /** map[i] = index in the original string of the char that produced text[i]. */
  map: number[];
}

/** Normalise and keep a mapping back to original offsets (for highlighting). */
export function normalizeWithMap(original: string): NormalizedText {
  const out: string[] = [];
  const map: number[] = [];
  let lastWasSpace = true; // trims leading whitespace
  // Iterate by code point so surrogate pairs map to their first code unit.
  let i = 0;
  for (const ch of original) {
    const idx = i;
    i += ch.length;
    const folded = CHAR_FOLDS[ch] ?? ch.normalize("NFKC");
    for (const c of folded) {
      if (WS.test(c)) {
        if (lastWasSpace) continue;
        out.push(" ");
        map.push(idx);
        lastWasSpace = true;
      } else {
        out.push(c);
        map.push(idx);
        lastWasSpace = false;
      }
    }
  }
  if (out.length > 0 && out[out.length - 1] === " ") {
    out.pop();
    map.pop();
  }
  return { text: out.join(""), map };
}

export function normalizeText(s: string): string {
  return normalizeWithMap(s).text;
}

export interface Span {
  start: number;
  end: number;
}

/**
 * Locate `quote` inside `haystack` using the evidence normalisation.
 * Returns the span in ORIGINAL `haystack` offsets, or null if not present.
 * An empty / whitespace-only quote never matches.
 */
export function findEvidence(haystack: string | NormalizedText, quote: string): Span | null {
  const h = typeof haystack === "string" ? normalizeWithMap(haystack) : haystack;
  const q = normalizeText(quote);
  if (q.length === 0) return null;
  const at = h.text.indexOf(q);
  if (at < 0) return null;
  const start = h.map[at]!;
  const lastIdx = h.map[at + q.length - 1]!;
  // end is exclusive; extend past a surrogate pair if needed
  const end = lastIdx + 1;
  return { start, end };
}

export function containsEvidence(haystack: string | NormalizedText, quote: string | null | undefined): boolean {
  if (!quote) return false;
  return findEvidence(haystack, quote) !== null;
}

export interface DelimiterCase {
  readonly script: string
  readonly input: string
  /** Expected substitution result. */
  readonly output: string
}

/** Commands whose delimiter also has a meaning of its own, next to ordinary uses of `&`. */
export const DELIMITER_CASES: readonly DelimiterCase[] = [
  { script: "s&a&b&", input: "abca", output: "bbca" },
  { script: "s&a&b&g", input: "abca", output: "bbcb" },
  { script: "s&a&&", input: "abca", output: "bca" },
  { script: "s&a&b&;s&c&d&", input: "abca", output: "bbda" },
  { script: String.raw`s&a&[\&]&g`, input: "abca", output: "[&]bc[&]" },
  { script: String.raw`s&a\&c&x&`, input: "a&c", output: "x" },
  { script: String.raw`s&a&<\0>&`, input: "abca", output: "<a>bca" },
  { script: String.raw`s&\(a\)&<\1>&`, input: "abca", output: "<a>bca" },
  { script: String.raw`s&a&\\&`, input: "abca", output: String.raw`\bca` },
  { script: "s/a/[&]/g", input: "abca", output: "[a]bc[a]" },
  { script: String.raw`s/a/[\&]/g`, input: "abca", output: "[&]bc[&]" },
  { script: "s,a,&&,", input: "abca", output: "aabca" },
  { script: String.raw`s|a|<&\|>|`, input: "abca", output: "<a|>bca" },
  { script: String.raw`s.a.\..`, input: "abca", output: ".bca" },
  { script: String.raw`s*a\*b*X*`, input: "a*b", output: "a*X" },
  { script: "s1a1&&1", input: "abca", output: "aabca" },
  { script: String.raw`s1a1\11`, input: "abca", output: "1bca" },
  { script: String.raw`s1\(a\)1\11`, input: "abca", output: "1bca" },
  { script: String.raw`s2\(a\)2\1\22`, input: "abca", output: "a2bca" },
  { script: String.raw`s0a0\00`, input: "abca", output: "0bca" },
]

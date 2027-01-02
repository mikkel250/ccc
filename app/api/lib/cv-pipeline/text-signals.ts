/**
 * Pure text extraction for the code check: numbers, years, hedges and named
 * terms, normalised so that differently written claims can be compared.
 *
 * Bias: when a comparison is unclear these functions report "no match". A
 * false alarm costs one revision; a miss ships an untrue claim.
 *
 * Declined: `unsafePatternReason` does not reject repeated alternatives that
 * overlap (`(?:a|aa)+`). Patterns come from this repo's config and the owner's
 * own manifest, never from a job description or a model, so the screen is best
 * effort against typing mistakes.
 */

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

const VULGAR_FRACTIONS: Record<string, string> = { "½": "1/2", "⅓": "1/3", "⅔": "2/3", "¼": "1/4", "¾": "3/4" };

/** Characters that print nothing: zero-width spaces and joiners, soft hyphens, variation selectors, U+034F. */
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

/** ASCII digit for a decimal digit of any script. Unicode encodes every script's digits in runs of ten, zero first. */
function asciiDigit(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  if (code < 128) return char;
  let zero = code;
  while (/^\p{Nd}$/u.test(String.fromCodePoint(zero - 1))) zero -= 1;
  return String((code - zero) % 10);
}

/**
 * One spelling for everything the extractors read: ASCII digits whatever the
 * script, plain spaces (no-break, thin, tab), a hyphen for the en dash, figure
 * dash and minus, straight quotes, no trademark signs and no characters that
 * print nothing (default-ignorable code points). Idempotent; keeps line breaks
 * and the em dash.
 */
export function normaliseText(text: string): string {
  return text
    .replace(/[½⅓⅔¼¾]/g, (char) => ` ${VULGAR_FRACTIONS[char]}`)
    // Before NFKC, which would write the sign into the word: `Terraform™` as `TerraformTM`.
    .replace(/[©®™]/g, " ")
    .replace(DEFAULT_IGNORABLE, "")
    .normalize("NFKC")
    .replace(DEFAULT_IGNORABLE, "")
    .replace(/\p{Nd}/gu, asciiDigit)
    // Arabic decimal point, thousands separator and percent sign.
    .replace(/\u066B/g, ".")
    .replace(/\u066C/g, ",")
    .replace(/\u066A/g, "%")
    .replace(/[^\S\r\n]/g, " ")
    .replace(/[\u2018\u2019\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2010-\u2013\u2212]/g, "-")
    .replace(/[\u223C\u2248]/g, "~");
}

const PRINTABLE_ASCII_OR_TAB = /^[\t\x20-\x7E]$/;
/** Latin letters with marks (U+00C0 to U+024F, U+1E00 to U+1EFF). The case classes leave out `÷`, `×` and the click letters that look like `!` and `|`. */
const LATIN_LETTER = /^(?=[\p{Lu}\p{Ll}\p{Lt}])[\u00C0-\u024F\u1E00-\u1EFF]$/u;

/**
 * Characters of `text` outside the closed set: tab, printable ASCII, Latin
 * letters and the configured `extra` ones. Returned once each as `U+XXXX`,
 * because an invisible or look-alike character is of no use when quoted.
 */
export function disallowedCharacters(text: string, extra: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  for (const char of text) {
    if (PRINTABLE_ASCII_OR_TAB.test(char) || LATIN_LETTER.test(char) || extra.has(char)) continue;
    found.add(`U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`);
  }
  return [...found];
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type UnsafePatternReason = "too_long" | "backreference" | "nested_quantifier";

/**
 * Static screen for operator-written patterns, so a careless one cannot stall
 * the process on a long draft. Reads the source only; never runs it. Rejects
 * backreferences and any group repeated without an upper limit (`*`, `+`,
 * `{n,}`) whose body also repeats without a limit, e.g. `(a+)+`.
 */
export function unsafePatternReason(source: string, maxChars: number): UnsafePatternReason | undefined {
  if (source.length > maxChars) return "too_long";
  /** One entry per open group: does its body repeat without a limit? */
  const open: boolean[] = [false];
  const unlimited = (at: number): number => {
    const found = /^(?:[*+]|\{\d+,\})/.exec(source.slice(at));
    return found ? found[0].length : 0;
  };
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      const next = source[i + 1] ?? "";
      if (/[1-9]/.test(next) || (next === "k" && source[i + 2] === "<")) return "backreference";
      i += 1;
    } else if (char === "[") {
      for (i += 1; i < source.length && source[i] !== "]"; i++) if (source[i] === "\\") i += 1;
    } else if (char === "(") {
      open.push(false);
    } else if (char === ")") {
      const inner = open.length > 1 ? open.pop() : false;
      const repeat = unlimited(i + 1);
      if (repeat > 0 && inner) return "nested_quantifier";
      if (repeat > 0 || inner) open[open.length - 1] = true;
      i += repeat;
    } else if (unlimited(i) > 0) {
      open[open.length - 1] = true;
      i += unlimited(i) - 1;
    }
  }
  return undefined;
}

/** Compile a configured, case-insensitive pattern; falls back for sources the Unicode mode rejects (`\-`). */
export function compilePattern(source: string, flags = ""): RegExp {
  try {
    // 2027-01-01: screened operator patterns or escaped literals, never raw request/model regex.
    return new RegExp(source, `iu${flags}`); // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  } catch {
    // 2027-01-01: same screened or escaped source, legacy non-Unicode syntax.
    return new RegExp(source, `i${flags}`); // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  }
}

/** Pattern source for a phrase: whole words, any spacing or hyphens between them. */
export function phrasePattern(phrase: string): string {
  const words = normaliseText(phrase).trim().split(/[\s-]+/).map(escapeRegExp);
  return `(?<![\\p{L}\\p{N}])${words.join("[\\s-]+")}(?![\\p{L}\\p{N}])`;
}

const WORD_START = "(?<![\\p{L}\\p{N}])";
const WORD_END = "(?![\\p{L}\\p{N}])";
/** Anything that is not a letter or digit. */
const SEPARATOR = "[^\\p{L}\\p{N}]";
/** A word with the signs that change what it says: `$90K`, `100%`, `C++`, `C#`. */
const SIGNED_WORD = /([$€£¥])?\s?([\p{L}\p{N}]+)(\s?%|[+#]+)?/gu;

/**
 * Pattern source for a name or phrase compared on its skeleton: letters and
 * digits in any case, with every run of other characters read as one space, so
 * `acme/labs` and `Acme. Labs` are `Acme Labs`. Matches whole words only.
 * `keepSigns` keeps a currency, percent, plus or hash sign that stands on a
 * word, so banning `100% automated` does not ban `100 automated tests`.
 */
export function skeletonPattern(phrase: string, keepSigns = false): string {
  const words = [...normaliseText(phrase).matchAll(SIGNED_WORD)].map(([, lead, word, trail]) =>
    keepSigns
      ? `${lead ? `${escapeRegExp(lead)}\\s?` : ""}${escapeRegExp(word)}${trail ? `\\s?${escapeRegExp(trail.trim())}` : ""}`
      : escapeRegExp(word)
  );
  // Nothing but signs: no skeleton to compare, so the text is taken literally.
  if (words.length === 0) return phrasePattern(phrase);
  return `${WORD_START}${words.join(`${SEPARATOR}+`)}${WORD_END}`;
}

/** The normalised letters and digits of a name run together, preserving their original case. */
export function squashedName(name: string): string {
  return normaliseText(name).replace(new RegExp(SEPARATOR, "gu"), "");
}

/** Pattern source for a name whatever separates its letters, or nothing: `AcmeLabs`, `ac-me labs`. Whole words only. */
export function squashedPattern(name: string): string {
  // /iu does not fold dotted capital I to i. Keep both the exact and the lower-case spelling.
  const letters = [...squashedName(name)].map((letter) => letter === "İ" ? "[İi]" : letter);
  return `${WORD_START}${letters.join(`${SEPARATOR}*`)}${WORD_END}`;
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

export type NumberUnit =
  | "plain" | "percent" | "usd" | "eur" | "gbp" | "jpy" | "times"
  /** Percentage points: `35 points`, `35 pp`. Not the same claim as 35%. */
  | "points"
  /** `half`, `a third`, `1/4`: value between 0 and 1. */
  | "fraction"
  /** `3rd`, `third hire`. */
  | "ordinal"
  /** `dozens`, `tens of thousands`: matches only the same wording. */
  | "vague";

export interface NumberReading {
  value: number;
  unit: NumberUnit;
  /** Canonical unit of measure, e.g. "year", "ms", "gb". */
  measure?: string;
}

export interface NumberSignal {
  raw: string;
  start: number;
  /** End of the number with its scale and unit sign (`$50K`, `40%`). */
  end: number;
  /** End including a unit of measure (`10 years`). */
  unitEnd: number;
  /** Literal reading first, then readings inferred from a range (`$50-100K`: 50 and 50,000 dollars). */
  readings: NumberReading[];
  isYear: boolean;
  /** An ordinal written as a word; only meaningful when a fact uses digit ordinals. */
  wordOrdinal: boolean;
  /** True when this is the second half of a range, so it shares the first half's hedge. */
  continuesRange: boolean;
  /** Lower-case words right after the number that say what it counts: `85 regional clinics` gives `regional`, `clinics`. */
  subject: string[];
  /** The one of those words that is counted: `clinics`. A best guess. */
  noun?: string;
  /** True for the size of a group of people: `a team of 3`, `a 3-person team`. */
  sizesGroup: boolean;
  /** The period the amount is for, when the text says so next to it: `$120K a year`, `30 tickets daily`. */
  period?: string;
  /** End of the words that give the period, when they follow the number. */
  periodEnd?: number;
  /** Periods named a few words before an amount that has none of its own (`Annual targets included savings of $120K`). Good as a source, never a claim. */
  nearPeriods: string[];
}

const SCALES: Record<string, number> = {
  k: 1e3, m: 1e6, mm: 1e6, mn: 1e6, bn: 1e9, tn: 1e12,
  hundred: 100, thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12, dozen: 12,
};
const CURRENCY_SIGNS: Record<string, NumberUnit> = { "US$": "usd", $: "usd", "€": "eur", "£": "gbp", "¥": "jpy" };

const MEASURES: [RegExp, string][] = [
  [/^(?:ms|msecs?|milliseconds?)$/, "ms"],
  [/^(?:s|secs?|seconds?)$/, "second"],
  [/^(?:mins?|minutes?)$/, "minute"],
  [/^(?:h|hrs?|hours?)$/, "hour"],
  [/^days?$/, "day"],
  [/^(?:wks?|weeks?)$/, "week"],
  [/^(?:mos?|months?)$/, "month"],
  [/^quarters?$/, "quarter"],
  [/^(?:yrs?|years?)$/, "year"],
  [/^decades?$/, "decade"],
  [/^[kmgtp]i?b$/, "bytes:"],
  [/^[kmg]bps$/, "bps:"],
  [/^(?:rps|qps|tps|fps|px|kg|km)$/, "raw:"],
];
const TIME_MEASURES: ReadonlySet<string> = new Set([
  "ms", "second", "minute", "hour", "day", "week", "month", "quarter", "year", "decade",
]);

function canonicalMeasure(word: string): string | undefined {
  const lower = word.toLowerCase();
  const found = MEASURES.find(([pattern]) => pattern.test(lower));
  if (!found) return undefined;
  return found[1].endsWith(":") ? lower : found[1];
}

const SMALL_NUMBERS: Record<string, number> = Object.fromEntries(
  ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
    "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"].map((word, i) => [word, i])
);
const TENS: Record<string, number> = Object.fromEntries(
  ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"].map((word, i) => [word, (i + 2) * 10])
);
const ORDINALS: Record<string, number> = Object.fromEntries(
  ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth"]
    .map((word, i) => [word, i + 1])
);
const VAGUE: Record<string, number> = {
  tens: 10, dozens: 12, hundreds: 100, thousands: 1e3, millions: 1e6, billions: 1e9,
};
const MULTIPLIER_WORDS: Record<string, number> = {
  twice: 2, doubled: 2, doubling: 2, tripled: 3, tripling: 3, trebled: 3, quadrupled: 4, quadrupling: 4,
};
const FRACTION_WORDS: Record<string, number> = {
  third: 1 / 3, thirds: 1 / 3, quarter: 1 / 4, quarters: 1 / 4, half: 1 / 2, halves: 1 / 2,
};

function lookup<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

const PERCENT_SIGN = "(?:\\s?%|[\\s-]?(?:percent|per cent|pct)\\b)";
/** First match wins, so percentage points are tried before percent. */
const UNIT_SIGNS: [RegExp, NumberUnit][] = [
  [new RegExp(`^${PERCENT_SIGN}?[\\s-]?(?:percentage[\\s-]points?|points?|pts|pp)\\b`, "i"), "points"],
  [new RegExp(`^${PERCENT_SIGN}`, "i"), "percent"],
  // `3x`, `3 x faster`, `3 × faster`: a multiplier sign may stand apart from its number.
  [/^(?:\s?[x×](?![\p{L}\p{N}])|[\s-]?fold\b|\s+times\b)/iu, "times"],
  [/^\s?(?:USD|dollars?)\b/i, "usd"],
  [/^\s?(?:EUR|euros?)\b/i, "eur"],
  [/^\s?(?:GBP|pounds?)\b/i, "gbp"],
];

/** Unit sign, multiplier, currency word and unit of measure right after a number. */
function readUnit(text: string, from: number): { unit?: NumberUnit; end: number; measure?: string; unitEnd: number } {
  const end = from;
  const rest = text.slice(from);
  for (const [pattern, unit] of UNIT_SIGNS) {
    const sign = pattern.exec(rest);
    if (sign) return { unit, end: end + sign[0].length, unitEnd: end + sign[0].length };
  }
  const measured = /^\+?[\s-]?(?:(?:business|working|calendar|full|consecutive|straight)\s)?([a-z]+)\b/i.exec(rest);
  const measure = measured ? canonicalMeasure(measured[1]) : undefined;
  return { end, measure, unitEnd: measure && measured ? end + measured[0].length : end };
}

/** Words that end the phrase naming what a number counts. */
const SUBJECT_STOP: ReadonlySet<string> = new Set([
  "a", "an", "the", "of", "on", "in", "at", "for", "to", "from", "by", "with", "per", "and", "or", "but", "as", "than",
  "that", "who", "which", "whose", "while", "when", "where", "across", "over", "under", "into", "onto", "during",
  "through", "via", "within", "without", "after", "before", "each", "every", "is", "was", "were", "are", "be", "been",
  "had", "has", "have", "did", "do", "does", "we", "i", "it", "they", "he", "she", "you", "this", "these", "those",
  "its", "their", "our", "my", "your", "more", "less", "fewer", "faster", "slower", "higher", "lower", "better",
  "worse", "times", "plus", "minus", "about", "around", "up", "down", "out", "off", "so", "if", "then", "now", "not", "no",
]);
const MAX_SUBJECT_WORDS = 3;

const PERIOD_WORDS: Record<string, string> = {
  annual: "year", annually: "year", yearly: "year", quarterly: "quarter", monthly: "month", weekly: "week", daily: "day", hourly: "hour",
};
const PERIOD_WORD_LIST = Object.keys(PERIOD_WORDS).join("|");
const PERIOD_UNITS: Record<string, string> = { annum: "year", y: "year", qtr: "quarter", q: "quarter", d: "day" };
/** `/yr`, ` a year`, ` per working day`, but not ` a year later`. */
const PERIOD_UNIT =
  "(?:\\s*\\/\\s*|[\\s-]+(?:per|each|every|an?(?![\\s-]+(?:second|sec|s|minute|min)\\b))[\\s-]+)" +
  "(?:(?:single|working|business|calendar)\\s+)?" +
  "(?<unit>years?|yrs?|y|annum|quarters?|qtr|q|months?|mos?|weeks?|wks?|days?|d|hours?|hrs?|h|minutes?|mins?|seconds?|secs?|s)\\b" +
  "(?!\\s+(?:later|ago|earlier|early)\\b)";
/**
 * A period right after an amount or the words it counts: `/yr`, `a year`,
 * `per working day`, `annually`; after `(est.)`, `or so` or a short `in vendor
 * costs` too. `a year later` is a point in time. `a second` is left out, since
 * it is mostly an ordinal.
 */
const PERIOD_AFTER = new RegExp(
  "\\+?(?:\\s*\\([^()\\n]{0,30}\\)|\\s+or\\s+(?:so|more|less|fewer))?" +
    "(?:\\s+(?:in|of|from|for|on|across)(?:\\s+\\p{L}+){1,3}?)?" +
    `(?:${PERIOD_UNIT}|[\\s-]+(?<word>${PERIOD_WORD_LIST})\\b)`,
  "iuy"
);
/** `monthly savings: $120K`, `monthly savings of about $120K`; before an amount of money also `cut monthly spend by $120K`. */
const PERIOD_BEFORE = new RegExp(
  `(?<![\\p{L}\\p{N}])(${PERIOD_WORD_LIST})(?:(?:\\s+\\p{L}+){1,2}\\s+(of|by)\\s+|(?:\\s+\\p{L}+){0,2}\\s*:\\s*)(?:[\\p{L}.]+\\s+){0,3}~?$`, "iu"
);
const PERIOD_NEAR = new RegExp(`(?<![\\p{L}\\p{N}])(?:${PERIOD_WORD_LIST})(?![\\p{L}\\p{N}])`, "giu");
const PERIOD_ANYWHERE = new RegExp(`${PERIOD_UNIT}|${PERIOD_NEAR.source}`, "iu");
/** Characters before an amount searched for its period. */
const PERIOD_LOOK_BACK_CHARS = 60;
const MONEY_UNITS: ReadonlySet<NumberUnit> = new Set(["usd", "eur", "gbp", "jpy"]);

/** The period of the amount ending at `from`, whose counted words end at `counted`. */
function periodAfter(text: string, from: number, counted: number): { period: string; end: number } | undefined {
  for (const at of new Set([from, counted])) {
    PERIOD_AFTER.lastIndex = at;
    const found = PERIOD_AFTER.exec(text);
    const { unit = "", word = "" } = found?.groups ?? {};
    const period = lookup(PERIOD_WORDS, word.toLowerCase()) ?? lookup(PERIOD_UNITS, unit.toLowerCase()) ?? canonicalMeasure(unit);
    if (found && period !== undefined) return { period, end: found.index + found[0].length };
  }
  return undefined;
}

/** True when a text states a period anywhere, with an amount or without one ("the weekly rota", "twice a year"). */
export function statesPeriod(text: string): boolean {
  return PERIOD_ANYWHERE.test(` ${normaliseText(text)}`);
}

/** The words after a number that say what it counts, up to the first stop word, number or punctuation mark. */
function countedWords(text: string, from: number): { words: string[]; end: number } {
  const words: string[] = [];
  const next = /\+?[ -]+(\p{L}[\p{L}']*)/uy;
  let at = from;
  while (words.length < MAX_SUBJECT_WORDS) {
    next.lastIndex = at;
    const found = next.exec(text);
    if (!found) break;
    const word = found[1].toLowerCase();
    const isNumberWord =
      lookup(SMALL_NUMBERS, word) !== undefined || lookup(TENS, word) !== undefined || lookup(SCALES, word) !== undefined;
    if (SUBJECT_STOP.has(word) || isNumberWord) break;
    if (lookup(PERIOD_WORDS, word) === undefined) words.push(word);
    // `30 tickets daily` ends there; `40 weekly bookings` goes on to what is counted.
    else if (words.length > 0) break;
    at = next.lastIndex;
  }
  return { words, end: at };
}

/** Spellings of one noun, singular or plural: `clinics` and `clinic`, `boxes` and `box`. */
function nounForms(word: string): string[] {
  const forms = [word];
  if (word.endsWith("ies")) forms.push(`${word.slice(0, -3)}y`);
  if (word.endsWith("es")) forms.push(word.slice(0, -2));
  if (word.endsWith("s")) forms.push(word.slice(0, -1));
  return forms;
}

const IRREGULAR_PLURALS: ReadonlySet<string> = new Set(["people", "staff", "children", "men", "women"]);
const NOT_PLURAL = /(?:ss|us|is)$/;
function isPlural(word: string): boolean {
  return IRREGULAR_PLURALS.has(word) || (word.length > 2 && word.endsWith("s") && !NOT_PLURAL.test(word));
}

/**
 * Best guess at the noun a number counts among the words after it: the first
 * plural (`85 community clinics rely`), the last of several side by side (`3
 * operations engineers`), the word joined by a hyphen (`85-clinic service`),
 * otherwise the last word.
 */
function countedNoun(words: string[], hyphenated: boolean): string | undefined {
  if (hyphenated) return words[0];
  let at = words.findIndex(isPlural);
  if (at < 0) return words[words.length - 1];
  while (at + 1 < words.length && isPlural(words[at + 1])) at += 1;
  return words[at];
}

const PEOPLE_GROUPS: ReadonlySet<string> = new Set(["team", "staff", "group", "crew"]);
/** `a team of`, `a staff of about`: what stands before the size of a group. */
const GROUP_OF = /(?<![\p{L}\p{N}])(?:team|staff|group|crew)s?\s+of\s+(?:[\p{L}.]+\s+){0,2}~?$/iu;
/** Characters before a number searched for `team of`. */
const GROUP_LOOK_BACK_CHARS = 40;

/** `85-person team`, `3 person crew`: the number is the size of the group. */
function sizesGroup(words: string[], hyphenated: boolean): boolean {
  const group = words.findIndex((word, i) => i > 0 && PEOPLE_GROUPS.has(word));
  return group > 0 && (hyphenated || !words.slice(0, group).some(isPlural));
}

/** True when two numbers count the same noun, singular or plural (`85 senior engineers`, `one engineer`). */
export function countsSameNoun(a: NumberSignal, b: NumberSignal): boolean {
  if (a.noun === undefined || b.noun === undefined) return false;
  const forms = nounForms(b.noun);
  return nounForms(a.noun).some((form) => forms.includes(form));
}

/** A word with its plain endings taken off: `loading`, `loaded` and `loads` all give `load`. */
function wordForms(word: string): string[] {
  const forms = nounForms(word);
  const stem = /^(\p{L}{3,})(?:ing|ed)$/u.exec(word)?.[1];
  return stem === undefined ? forms : [...forms, stem, `${stem}e`];
}

const AMOUNT_WORDS: ReadonlySet<string> = new Set([
  "percent", "per", "cent", "pct", "percentage", "point", "points", "pts", "pp", "fold", "time", "times",
]);

/**
 * True when two texts share a word that says something: not a stop word, a
 * number, a period, a unit or one of `ignore`. Also true when `source` has no
 * such word to share.
 */
export function sharesContentWord(line: string, source: string, ignore: ReadonlySet<string>): boolean {
  const tables: Record<string, unknown>[] = [SMALL_NUMBERS, TENS, SCALES, ORDINALS, VAGUE, MULTIPLIER_WORDS, FRACTION_WORDS, PERIOD_WORDS];
  const content = (text: string) =>
    [...normaliseText(text).toLowerCase().matchAll(/\p{L}{2,}/gu)]
      .map((match) => match[0])
      .filter(
        (word) =>
          !SUBJECT_STOP.has(word) && !AMOUNT_WORDS.has(word) && !ignore.has(word) &&
          canonicalMeasure(word) === undefined && tables.every((table) => lookup(table, word) === undefined)
      );
  const wanted = content(source);
  if (wanted.length === 0) return true;
  const forms = new Set(wanted.flatMap(wordForms));
  return content(line).some((word) => wordForms(word).some((form) => forms.has(form)));
}

function signal(text: string, start: number, end: number, unitEnd: number, reading: NumberReading, extra: Partial<NumberSignal> = {}): NumberSignal {
  const counted = countedWords(text, unitEnd);
  const hasPeriod = !extra.isYear && reading.unit !== "ordinal";
  const after = hasPeriod ? periodAfter(text, unitEnd, counted.end) : undefined;
  const before = text.slice(Math.max(0, start - PERIOD_LOOK_BACK_CHARS), start).split(/[.!?;](?=\s)|\n/).pop() ?? "";
  const lead = hasPeriod && !after ? PERIOD_BEFORE.exec(before) : null;
  const leads = lead !== null && (lead[2]?.toLowerCase() !== "by" || MONEY_UNITS.has(reading.unit));
  const hyphenated = text[unitEnd] === "-";
  return {
    raw: text.slice(start, end).trim(),
    start, end, unitEnd,
    readings: [reading],
    isYear: false,
    wordOrdinal: false,
    continuesRange: false,
    subject: counted.words,
    noun: countedNoun(counted.words, hyphenated),
    sizesGroup:
      GROUP_OF.test(text.slice(Math.max(0, start - GROUP_LOOK_BACK_CHARS), start)) || sizesGroup(counted.words, hyphenated),
    ...(after ? { period: after.period, periodEnd: after.end } : {}),
    ...(leads ? { period: PERIOD_WORDS[lead[1].toLowerCase()] } : {}),
    nearPeriods: hasPeriod ? [...before.matchAll(PERIOD_NEAR)].map((match) => PERIOD_WORDS[match[0].toLowerCase()]) : [],
    ...extra,
  };
}

/** Words that make the four digits after them a date even when a plural noun follows: `since 2019 engineers have ...`. */
const DATE_LEAD =
  /(?<![\p{L}\p{N}])(?:since|during|until|till|throughout|early|late|mid|jan\p{L}*|feb\p{L}*|mar\p{L}*|apr\p{L}*|may|jun\p{L}*|jul\p{L}*|aug\p{L}*|sep\p{L}*|oct\p{L}*|nov\p{L}*|dec\p{L}*)[\s-]+$/iu;

/**
 * `2000 users`, `2019 active clinics`: four digits that count something are a
 * quantity, not a year. After `in` only a noun right behind the number makes it
 * one: `in 2000 lines`, but `in 2021 cut costs`.
 */
function countsSomething(text: string, start: number, end: number): boolean {
  const { words } = countedWords(text, end);
  const before = text.slice(0, start);
  if (words.length === 0 || DATE_LEAD.test(before)) return false;
  const next = /^\s+(\p{L}+)/u.exec(text.slice(end))?.[1].toLowerCase() ?? "";
  return isPlural(/(?<![\p{L}\p{N}])in\s+$/iu.test(before) ? next : words[words.length - 1]);
}

/**
 * For questions asked left to right: how far the signals that start before
 * `position` reach, by `endOf` (-1 when none does). A position is inside an
 * earlier signal when that reach lies beyond it. Each signal is looked at once
 * over all the questions, so a scan stays linear in the text however many
 * numbers it holds. Positions must not go down from one call to the next.
 */
function reachOf(signals: NumberSignal[], endOf: (signal: NumberSignal) => number): (position: number) => number {
  const byStart = [...signals].sort((a, b) => a.start - b.start);
  let next = 0;
  let reach = -1;
  return (position) => {
    for (; next < byStart.length && byStart[next].start < position; next++) reach = Math.max(reach, endOf(byStart[next]));
    return reach;
  };
}

/** `1/3`, `3/4`. Other slashed pairs (`24/7`) stay two numbers. */
function scanSlashFractions(text: string): NumberSignal[] {
  return [...text.matchAll(/(?<![\p{L}\p{N}/.])([1-3])\/([234])(?![\p{L}\p{N}/])/gu)]
    .filter((m) => Number(m[1]) < Number(m[2]))
    .map((m) => {
      const end = m.index! + m[0].length;
      return signal(text, m.index!, end, end, { value: Number(m[1]) / Number(m[2]), unit: "fraction" });
    });
}

/**
 * Digits not attached to letters. `EC2`, `GPT-4`, `sub-200ms` and `3.11.2` are
 * left to the term check, which compares them whole.
 */
const DIGITS =
  /(?:(US\$|[$€£¥])\s?|(?<![\p{L}\p{N}_$€£¥]|\d\.|(?<![\p{L}\p{N}])\p{L}+-))(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?!\d|\.\d)/gu;

function scanDigits(text: string, taken: NumberSignal[]): NumberSignal[] {
  const found: NumberSignal[] = [];
  const takenReach = reachOf(taken, (t) => t.end);
  for (const match of text.matchAll(DIGITS)) {
    const start = match.index!;
    // Overlaps a number already read: one that starts before this match ends and ends after it starts.
    if (takenReach(start + match[0].length) > start) continue;
    let end = start + match[0].length;
    const digits = match[2];
    let value = Number(digits.replace(/,/g, ""));
    let unit: NumberUnit = match[1] ? CURRENCY_SIGNS[match[1]] : "plain";

    const attached = /^[a-z]+/i.exec(text.slice(end))?.[0] ?? "";
    const attachedLower = attached.toLowerCase();
    const attachedScale =
      attachedLower === "b" ? (attached === "B" || unit !== "plain" ? 1e9 : undefined) : lookup(SCALES, attachedLower);
    if (/^(?:st|nd|rd|th)$/.test(attachedLower)) {
      end += attached.length;
      found.push(signal(text, start, end, end, { value, unit: "ordinal" }));
      continue;
    }
    if (attachedLower === "s" && /^\d{3}0$/.test(digits)) {
      end += 1;
      found.push(signal(text, start, end, end, { value, unit, measure: "decade" }, { isYear: true }));
      continue;
    }
    if (attachedScale !== undefined) {
      value *= attachedScale;
      end += attached.length;
    } else if (attached && !/^(?:x|fold|percent|pct|pp|pts|points?|usd|eur|gbp)$/.test(attachedLower) && !canonicalMeasure(attached)) {
      continue; // `2FA`, `3D`: a name, not a quantity.
    }
    const scaleWord = /^[\s-](hundred|thousand|million|billion|trillion|dozen)\b/i.exec(text.slice(end));
    if (scaleWord) {
      value *= SCALES[scaleWord[1].toLowerCase()];
      end += scaleWord[0].length;
    }
    const after = readUnit(text, end);
    if (after.unit && unit === "plain") unit = after.unit;
    const isYear =
      /^(?:19|20)\d{2}$/.test(digits) && end === start + 4 && after.end === end &&
      unit === "plain" && !after.measure && text[end] !== "+" && !countsSomething(text, start, end);
    found.push(signal(text, start, after.end, after.unitEnd, { value, unit, measure: after.measure }, { isYear }));
  }
  return found;
}

interface Word { text: string; start: number; end: number }

/** Greedy English number: `two hundred and fifty`, `twenty-five`, `dozen`. */
function readNumberWords(text: string, words: Word[], from: number): { value: number; next: number } | undefined {
  let total = 0;
  let current: number | undefined;
  let last: "unit" | "teen" | "tens" | "hundred" | "scale" | undefined;
  let i = from;
  for (; i < words.length; i++) {
    if (i > from && !/^[\s-]$/.test(text.slice(words[i - 1].end, words[i].start))) break;
    const word = words[i].text;
    const small = lookup(SMALL_NUMBERS, word);
    const tens = lookup(TENS, word);
    if (small !== undefined && small > 0 && small < 10) {
      if (current !== undefined && last !== "tens" && last !== "hundred") break;
      current = (current ?? 0) + small;
      last = "unit";
    } else if (small !== undefined || tens !== undefined) {
      if (current !== undefined && last !== "hundred") break;
      current = (current ?? 0) + (small ?? tens ?? 0);
      last = tens !== undefined ? "tens" : "teen";
    } else if (word === "hundred" || word === "dozen") {
      if (last === "hundred") break;
      current = (current ?? 1) * SCALES[word];
      last = "hundred";
    } else if (word === "thousand" || word === "million" || word === "billion" || word === "trillion") {
      total += (current ?? 1) * SCALES[word];
      current = undefined;
      last = "scale";
    } else if (word === "and" && (last === "hundred" || last === "scale")) {
      const next = words[i + 1]?.text ?? "";
      if (lookup(SMALL_NUMBERS, next) === undefined && lookup(TENS, next) === undefined) break;
    } else {
      break;
    }
  }
  return i === from ? undefined : { value: total + (current ?? 0), next: i };
}

function isIdiomaticOne(words: Word[], i: number): boolean {
  return (
    /^(?:of|another|off)$/.test(words[i + 1]?.text ?? "") ||
    /^(?:no|every|any|each|some|this|that|which)$/.test(words[i - 1]?.text ?? "")
  );
}

/** Where the text before `position` ends once the white space at its end is left off. */
function endOfTextBefore(text: string, position: number): number {
  let end = position;
  while (end > 0 && /\s/.test(text[end - 1])) end -= 1;
  return end;
}

function scanWords(text: string, taken: NumberSignal[]): NumberSignal[] {
  const words: Word[] = [...text.matchAll(/[a-z]+/gi)].map((m) => ({
    text: m[0].toLowerCase(), start: m.index!, end: m.index! + m[0].length,
  }));
  const found: NumberSignal[] = [];
  // What the words need to know about the numbers read so far, kept as single values and sets
  // so that no word looks through the earlier numbers.
  const takenReach = reachOf(taken, (t) => t.unitEnd);
  const takenEnds = new Set(taken.flatMap((t) => [t.end, t.unitEnd]));
  const periodEnds = new Set(taken.flatMap((t) => (t.periodEnd === undefined ? [] : [t.periodEnd])));
  /** The furthest unit boundary of the numbers found here. They all start before the word being read. */
  let foundReach = -1;
  const keep = (read: NumberSignal): void => {
    found.push(read);
    foundReach = Math.max(foundReach, read.unitEnd);
    if (read.periodEnd !== undefined) periodEnds.add(read.periodEnd);
  };
  const add = (from: number, to: number, reading: NumberReading, extra?: Partial<NumberSignal>) =>
    keep(signal(text, words[from].start, words[to].end, words[to].end, reading, extra));

  for (let i = 0; i < words.length; i++) {
    const { text: word, start } = words[i];
    // Already read: as digits, or as the unit of a number in words (the `second` of `one second` is no ordinal).
    if (takenReach(start + 1) > start || foundReach > start) continue;
    // Part of a name such as `One2Many`.
    if (/[\p{N}_]/u.test(text[start - 1] ?? "") || /[\p{N}_]/u.test(text[words[i].end] ?? "")) continue;
    const next = words[i + 1]?.text ?? "";

    const vague = lookup(VAGUE, word);
    if (vague !== undefined) {
      const outer = next === "of" ? lookup(VAGUE, words[i + 2]?.text ?? "") : undefined;
      add(i, outer === undefined ? i : i + 2, { value: vague * (outer ?? 1), unit: "vague" });
      if (outer !== undefined) i += 2;
      continue;
    }

    const fraction = lookup(FRACTION_WORDS, next);
    const isParty = /^part(?:y|ies)$/.test(words[i + 2]?.text ?? "");
    // `$20K a quarter`: straight after an amount, `a quarter` is the period it covers, not a fraction.
    const isPeriod =
      word === "a" && next === "quarter" &&
      (takenEnds.has(endOfTextBefore(text, start)) || periodEnds.has(words[i + 1].end));
    if (fraction !== undefined && !isParty && !isPeriod && /^(?:a|one|two|three)$/.test(word)) {
      const count = word === "a" ? 1 : SMALL_NUMBERS[word];
      if (count * fraction < 1) {
        add(i, i + 1, { value: count * fraction, unit: "fraction" });
        i += 1;
        continue;
      }
    }
    if (word === "half" && (next === "a" || next === "an")) {
      const scale = lookup(SCALES, words[i + 2]?.text ?? "");
      if (scale !== undefined) {
        add(i, i + 2, { value: scale / 2, unit: "plain" });
        i += 2;
        continue;
      }
    }
    if (/^(?:half|halved|halving)$/.test(word) || (word === "quarter" && next === "of")) {
      add(i, i, { value: word === "quarter" ? 1 / 4 : 1 / 2, unit: "fraction" });
      continue;
    }

    const fold = /^([a-z]+)fold$/.exec(word);
    const times = lookup(MULTIPLIER_WORDS, word) ?? (fold ? lookup(SMALL_NUMBERS, fold[1]) : undefined);
    if (times !== undefined) {
      add(i, i, { value: times, unit: "times" });
      continue;
    }
    const ordinal = lookup(ORDINALS, word);
    if (ordinal !== undefined) {
      if (!/^part(?:y|ies)$/.test(next)) add(i, i, { value: ordinal, unit: "ordinal" }, { wordOrdinal: true });
      continue;
    }

    if (word === "one" && isIdiomaticOne(words, i)) continue;
    const number = readNumberWords(text, words, i);
    if (!number) continue;
    const vagueCount = /^(?:few|several|couple|many)$/.test(words[i - 1]?.text ?? "");
    const after = readUnit(text, words[number.next - 1].end);
    keep(
      signal(text, start, after.end, after.unitEnd, {
        value: number.value,
        unit: vagueCount ? "vague" : after.unit ?? "plain",
        measure: after.measure,
      })
    );
    i = number.next - 1;
  }
  return found;
}

/** Let the two halves of `$50-100K`, `5 to 10%` or `40 minutes to 5` share units and scale. */
function linkRanges(text: string, signals: NumberSignal[]): void {
  for (let i = 1; i < signals.length; i++) {
    const left = signals[i - 1];
    const right = signals[i];
    if (!/^\s*(?:-|–|—|to|and|or)\s*$/i.test(text.slice(left.unitEnd, right.start))) continue;
    right.continuesRange = true;
    // `3 to 5 engineers`: both halves count engineers.
    if (left.subject.length === 0) Object.assign(left, { subject: right.subject, noun: right.noun });
    if (left.sizesGroup) right.sizesGroup = true;
    if (left.period === undefined && right.period !== undefined) Object.assign(left, { period: right.period, periodEnd: right.periodEnd });
    const [a] = left.readings;
    const [b] = right.readings;
    const rangeUnits: NumberUnit[] = ["plain", "percent", "points", "usd", "eur", "gbp", "jpy", "times"];
    if (!rangeUnits.includes(a.unit) || !rangeUnits.includes(b.unit) || left.isYear || right.isYear) continue;
    const share = (own: NumberReading, other: NumberReading): NumberReading => ({
      value: own.value,
      unit: own.unit === "plain" ? other.unit : own.unit,
      measure: own.measure ?? other.measure,
    });
    const scale = /(?:[kmb]|bn|mm|mn|thousand|million|billion)$/i.exec(right.raw);
    const scaleValue = scale ? (scale[0].toLowerCase() === "b" ? 1e9 : lookup(SCALES, scale[0].toLowerCase())) : undefined;
    const shared = share(a, b);
    left.readings.push(shared);
    if (scaleValue && a.value < scaleValue) left.readings.push({ ...shared, value: a.value * scaleValue });
    right.readings.push(share(b, a));
  }
}

export function extractNumbers(text: string): NumberSignal[] {
  const normalised = normaliseText(text);
  const signals = scanSlashFractions(normalised);
  signals.push(...scanDigits(normalised, signals));
  signals.push(...scanWords(normalised, signals));
  signals.sort((a, b) => a.start - b.start);
  linkRanges(normalised, signals);
  return signals;
}

function sameValue(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

/** `a third` equals 33%, 33.3% or 0.33: the fraction cut or rounded to at most two decimals. */
function fractionMatches(fraction: number, other: NumberReading): boolean {
  if (other.unit !== "percent" && !(other.unit === "plain" && !other.measure && other.value < 1)) return false;
  const percent = other.unit === "percent" ? other.value : other.value * 100;
  return [1, 10, 100].some(
    (step) =>
      sameValue(percent, Math.floor(fraction * 100 * step) / step) ||
      sameValue(percent, Math.round(fraction * 100 * step) / step)
  );
}

function readingsMatch(a: NumberReading, b: NumberReading): boolean {
  if (a.unit === "fraction" && b.unit !== "fraction") return fractionMatches(a.value, b);
  if (b.unit === "fraction" && a.unit !== "fraction") return fractionMatches(b.value, a);
  return a.unit === b.unit && a.measure === b.measure && sameValue(a.value, b.value);
}

/** A stated period needs the same period in the source; leaving the period out claims less. */
function periodsMatch(line: NumberSignal, source: NumberSignal): boolean {
  if (line.period === undefined) return true;
  return source.period === undefined ? source.nearPeriods.includes(line.period) : source.period === line.period;
}

/**
 * True when `b`, a number in a source, supports `a`, a number in a line: value,
 * unit and unit of measure agree in at least one reading, and so does the
 * period when the line states one.
 */
export function numbersMatch(a: NumberSignal, b: NumberSignal): boolean {
  if (a.isYear !== b.isYear) return false; // `2,019 users` is not the year 2019.
  if (!periodsMatch(a, b)) return false;
  return a.readings.some((x) => b.readings.some((y) => readingsMatch(x, y)));
}

export function isTimeQuantity(number: NumberSignal): boolean {
  return number.readings.some((r) => r.measure !== undefined && TIME_MEASURES.has(r.measure));
}

// ---------------------------------------------------------------------------
// Hedges
// ---------------------------------------------------------------------------

export interface HedgeClass {
  id: string;
  /** Example word shown to the reviser. */
  label: string;
  /** Words that hedge a number a few tokens later. */
  before: string[];
  /** Words that hedge a number from further back in the sentence ("Estimated yearly saving: 40%"). */
  wide?: string[];
  /** Words (or `+`) that hedge a number just before them. */
  after: string[];
  /** True for bounds: adding one to a bare number states a different number. */
  changesValue?: boolean;
  /** Bound words that only mean "during" next to a time ("over 6 months"). */
  durationWords?: string[];
}

export interface HedgeConfig {
  windowTokens: number;
  wideWindowTokens: number;
  afterWindowTokens: number;
  /** Phrases that contain a hedge word without hedging. */
  ignore: string[];
  /** Words that claim an exact figure when they stand right before a number, against any hedge near it: `exactly`. */
  precise?: string[];
  /** Short forms whose full stop does not end the sentence a hedge stands in: `Est. $120K`. */
  abbreviations?: string[];
  /** How a hedge reaches the quantities joined to the one it stands before ("an estimated $40K a year and $20K a quarter"). */
  coordination?: {
    /** Words that join two quantities, and the comma of a list. */
    joiners: string[];
    /** The only other words allowed between the joiner and the next quantity; anything else starts a new statement. */
    fillers: string[];
  };
  classes: HedgeClass[];
}

function lastTokens(text: string, count: number): string {
  return text.trimEnd().split(/\s+/).slice(-count).join(" ");
}

/** Remove phrases longest first so `no more than` is not also read as `more than`. */
function consume(text: string, phrases: { phrase: string; classId?: string }[]): Set<string> {
  let rest = text;
  const hits = new Set<string>();
  for (const { phrase, classId } of [...phrases].sort((a, b) => b.phrase.length - a.phrase.length)) {
    const pattern = /[\p{L}\p{N}]/u.test(phrase) ? phrasePattern(phrase) : escapeRegExp(phrase);
    const replaced = rest.replace(new RegExp(pattern, "giu"), " | ");
    if (replaced !== rest && classId) hits.add(classId);
    rest = replaced;
  }
  return hits;
}

interface HedgeRules {
  /** A sentence end before a number, and one after it. A full stop after an abbreviation is not one. */
  endBefore: RegExp;
  endAfter: RegExp;
  joiners: ReadonlySet<string>;
  /** Fillers plus every word of every hedge phrase. */
  fillers: ReadonlySet<string>;
  /** Classes that state a bound; a bound belongs to its own number only. */
  bounds: ReadonlySet<string>;
}

const hedgeRulesCache = new WeakMap<HedgeConfig, HedgeRules>();
function hedgeRules(config: HedgeConfig): HedgeRules {
  const cached = hedgeRulesCache.get(config);
  if (cached) return cached;
  const short = (config.abbreviations ?? []).map(escapeRegExp).join("|");
  const guard = short === "" ? "" : `(?<!(?<![\\p{L}\\p{N}])(?:${short}))`;
  const words = (phrases: string[]) => phrases.flatMap((phrase) => phrase.toLowerCase().split(/\s+/));
  const rules: HedgeRules = {
    endBefore: compilePattern(`${guard}[.!?;](?=\\s)|\\n`),
    endAfter: compilePattern(`${guard}[.!?;](?=\\s|$)|\\n`),
    joiners: new Set(words(config.coordination?.joiners ?? [])),
    fillers: new Set([
      ...words(config.coordination?.fillers ?? []),
      ...config.classes.flatMap((c) => words([...c.before, ...(c.wide ?? [])])),
    ]),
    bounds: new Set(config.classes.filter((c) => c.changesValue).map((c) => c.id)),
  };
  hedgeRulesCache.set(config, rules);
  return rules;
}

/**
 * Hedge classes attached to `numbers[index]`. `text` must already be normalised.
 * A hedge standing before one quantity also covers the quantities joined to it
 * in the same statement ("an estimated $40K a year and $20K a quarter").
 */
export function hedgeClassesFor(text: string, numbers: NumberSignal[], index: number, config: HedgeConfig): Set<string> {
  const { before, after } = hedgesAround(text, numbers, index, config);
  const classes = new Set([...before, ...after]);
  if (index === 0) return classes;
  if (numbers[index].continuesRange) {
    for (const id of hedgeClassesFor(text, numbers, index - 1, config)) classes.add(id);
  } else if (joinsPrevious(text, numbers, index, config)) {
    const { bounds } = hedgeRules(config);
    for (const id of leadingHedges(text, numbers, index - 1, config)) if (!bounds.has(id)) classes.add(id);
  }
  return classes;
}

/** What has been worked out for one list of numbers. Each hedge depends on the one before it, so a long list needs this. */
interface HedgeMemo {
  config: HedgeConfig;
  around: Map<number, { before: Set<string>; after: Set<string> }>;
  leading: Map<number, Set<string>>;
  joiner: Map<number, string | undefined>;
  /** True when a joiner word, not a comma, closes the list this number is in. */
  closed: Map<number, boolean>;
}

const hedgeMemos = new WeakMap<NumberSignal[], HedgeMemo>();
function hedgeMemo(numbers: NumberSignal[], config: HedgeConfig): HedgeMemo {
  const known = hedgeMemos.get(numbers);
  if (known?.config === config) return known;
  const memo: HedgeMemo = { config, around: new Map(), leading: new Map(), joiner: new Map(), closed: new Map() };
  hedgeMemos.set(numbers, memo);
  return memo;
}
function remember<T>(memo: Map<number, T>, index: number, compute: () => T): T {
  const known = memo.get(index);
  if (known !== undefined || memo.has(index)) return known as T;
  const value = compute();
  memo.set(index, value);
  return value;
}

/** Hedges standing before `numbers[index]`: its own, and those carried to it from the quantities it is joined to. */
function leadingHedges(text: string, numbers: NumberSignal[], index: number, config: HedgeConfig): Set<string> {
  return remember(hedgeMemo(numbers, config).leading, index, () => findLeadingHedges(text, numbers, index, config));
}

function findLeadingHedges(text: string, numbers: NumberSignal[], index: number, config: HedgeConfig): Set<string> {
  const classes = new Set(hedgesAround(text, numbers, index, config).before);
  if (index === 0) return classes;
  if (numbers[index].continuesRange) {
    for (const id of hedgeClassesFor(text, numbers, index - 1, config)) classes.add(id);
  } else if (joinsPrevious(text, numbers, index, config)) {
    for (const id of leadingHedges(text, numbers, index - 1, config)) classes.add(id);
  }
  return classes;
}

/**
 * The word (or comma) that joins `numbers[index]` to the number before it: at
 * most a few words precede it, only fillers follow it, and no sentence end or
 * semicolon intervenes. Any other word after it reads as a new statement ("...
 * and hired 3 engineers").
 */
function joinerBefore(text: string, numbers: NumberSignal[], index: number, config: HedgeConfig): string | undefined {
  return remember(hedgeMemo(numbers, config).joiner, index, () => findJoiner(text, numbers, index, config));
}

function findJoiner(text: string, numbers: NumberSignal[], index: number, config: HedgeConfig): string | undefined {
  const rules = hedgeRules(config);
  if (index === 0 || index >= numbers.length || rules.joiners.size === 0) return undefined;
  const gap = text.slice(numbers[index - 1].unitEnd, numbers[index].start);
  if (rules.endBefore.test(`${gap} `)) return undefined;
  const words = gap
    .toLowerCase()
    .replace(/,/g, " , ")
    .split(/\s+/)
    .map((word) => word.replace(/^[("'[]+|[)"'\]:]+$/g, ""))
    .filter(Boolean);
  const at = words.findLastIndex((word) => rules.joiners.has(word));
  if (at < 0 || words.slice(0, at).filter((word) => word !== ",").length > config.windowTokens) return undefined;
  return words.slice(at + 1).every((word) => rules.fillers.has(word)) ? words[at] : undefined;
}

/**
 * True when a hedge before the previous number reaches this one. A comma alone
 * is a list only between amounts of one unit ("$40K, $20K") or when a joiner
 * word closes the list further on ("30 people, 40 sites and 5 regions").
 */
function joinsPrevious(text: string, numbers: NumberSignal[], index: number, config: HedgeConfig): boolean {
  const joiner = joinerBefore(text, numbers, index, config);
  if (joiner !== ",") return joiner !== undefined;
  const { unit } = numbers[index].readings[0];
  if (unit !== "plain" && unit === numbers[index - 1].readings[0].unit) return true;
  return listIsClosed(text, numbers, index, config);
}

function listIsClosed(text: string, numbers: NumberSignal[], index: number, config: HedgeConfig): boolean {
  const { closed } = hedgeMemo(numbers, config);
  let last = index;
  while (!closed.has(last) && joinerBefore(text, numbers, last, config) === ",") last += 1;
  const answer = closed.get(last) ?? joinerBefore(text, numbers, last, config) !== undefined;
  for (let i = index; i <= last; i++) closed.set(i, answer);
  return answer;
}

/** True when a text holds a hedge word of any class, next to a number or not. */
export function statesHedge(text: string, config: HedgeConfig): boolean {
  const words = config.classes.flatMap((c) => [...c.before, ...(c.wide ?? []), ...c.after].map((phrase) => ({ phrase, classId: c.id })));
  return consume(normaliseText(text), [...config.ignore.map((phrase) => ({ phrase })), ...words]).size > 0;
}

function hedgesAround(
  text: string, numbers: NumberSignal[], index: number, config: HedgeConfig
): { before: Set<string>; after: Set<string> } {
  return remember(hedgeMemo(numbers, config).around, index, () => findHedgesAround(text, numbers, index, config));
}

function findHedgesAround(
  text: string, numbers: NumberSignal[], index: number, config: HedgeConfig
): { before: Set<string>; after: Set<string> } {
  const number = numbers[index];
  const rules = hedgeRules(config);
  const from = numbers[index - 1]?.unitEnd ?? 0;
  const sentence = text.slice(from, number.start).split(rules.endBefore).pop() ?? "";
  const ignored = config.ignore.map((phrase) => ({ phrase }));
  const phrases = (pick: (c: HedgeClass) => string[]) => [
    ...ignored,
    ...config.classes.flatMap((c) => pick(c).map((phrase) => ({ phrase, classId: c.id }))),
  ];
  const before = consume(lastTokens(sentence, config.windowTokens), phrases((c) => c.before));
  for (const id of consume(lastTokens(sentence, config.wideWindowTokens), phrases((c) => c.wide ?? []))) before.add(id);

  const after = new Set<string>();
  const until = numbers[index + 1]?.start ?? text.length;
  const following = text.slice(number.end, until).split(rules.endAfter)[0];
  const plus = config.classes.find((c) => c.after.includes("+"));
  if (plus && (text[number.end] === "+" || text[number.unitEnd] === "+")) after.add(plus.id);
  const afterWords = following.trim().split(/\s+/).slice(0, config.afterWindowTokens).join(" ");
  for (const id of consume(afterWords, phrases((c) => c.after.filter((p) => p !== "+")))) after.add(id);
  return { before, after };
}

// ---------------------------------------------------------------------------
// Terms
// ---------------------------------------------------------------------------

export interface TermRules {
  /** Ordinary words that are never checked, whatever their case. */
  exempt: string[];
  /** Words checked only when capitalised: `teams` is ordinary, `Teams` is a product. */
  capitalisedOnly: string[];
  /** Groups of names for the same thing. */
  aliases: string[][];
  /** Short forms whose full stop does not end a sentence: `Dr. Ash`, `Acme Inc. and`. */
  abbreviations?: string[];
  /**
   * Tool and technology names that need a source in any case and position (`terraform`, `Kafka pipelines`).
   * A name also listed in `capitalisedOnly` is checked only when capitalised.
   */
  knownTools?: string[];
}

export interface Term {
  text: string;
  /** Comparison key; pass to `TermSupport.has`. */
  key: string;
  /** Position among the text's tokens, for joining neighbours. */
  index: number;
  start: number;
  end: number;
  /** Acronym, inner capital, digit or symbol: a name even as the first word. */
  strong: boolean;
}

interface Token extends Term {
  capitalised: boolean;
  initial: boolean;
  numeric: boolean;
}

/** `Node.js`, `NodeJS` and `node js` share a key; a leading dot is kept so `.NET` is not `net`. */
export function termKey(text: string): string {
  const lower = normaliseText(text).toLowerCase().replace(/'(?:s|ve|m|ll|d|re|t)$/, "");
  const lead = lower.startsWith(".") ? "." : "";
  return lead + lower.replace(/[.'_\s-]/g, "");
}

const TOKEN = /(?:(?<![\p{L}\p{N}.])\.(?=\p{L}))?[\p{L}\p{N}][\p{L}\p{N}.+#&'_@]*/gu;
/** Longest run of spaces, bullets and quotes expected between a sentence break and its first word. */
const LOOK_BACK_CHARS = 40;
const ABBREVIATIONS = new Set(["eg", "ie", "vs", "etc", "incl", "approx"]);

function tokenise(text: string): Token[] {
  const normalised = normaliseText(text);
  const numbers = extractNumbers(normalised);
  const tokens: Token[] = [];
  for (const match of normalised.matchAll(TOKEN)) {
    let raw = match[0].replace(/[.'&_@]+$/, "");
    if (!/^[cg]\+\+$/i.test(raw)) raw = raw.replace(/\++$/, "");
    let start = match.index!;
    const end = start + raw.length;
    const previous = tokens[tokens.length - 1];
    // `GPT-4`, `SOC-2`, `sub-200ms`: a letter-hyphen-digit name is one token.
    if (previous && previous.end === start - 1 && normalised[start - 1] === "-" && /^\d/.test(raw) && /^\p{L}+$/u.test(previous.text)) {
      start = previous.start;
      raw = normalised.slice(start, end);
      tokens.pop();
    }
    const bare = raw.replace(/'(?:s|ve|m|ll|d|re|t)$/i, "");
    // A short look-back keeps this linear; the marker stops `^` matching mid-text.
    const from = Math.max(0, start - LOOK_BACK_CHARS);
    const before = `${from > 0 ? "\u0001" : ""}${normalised.slice(from, start)}`.replace(/["'([*_]+$/, "");
    const lineStart = /(?:^|\n)\s*(?:[-*•#>]+\s*|\d+[.)]\s+)?$/.test(before);
    const sentenceStart = /[.!?]\s+$/.test(before) && !(previous && ABBREVIATIONS.has(previous.key));
    tokens.push({
      text: bare,
      key: termKey(bare),
      index: tokens.length,
      start, end,
      strong:
        /^\p{Lu}{2,}s?$/u.test(bare) || /\p{Ll}\p{Lu}|\p{Lu}{2}/u.test(bare) ||
        (/\p{L}/u.test(bare) && /\p{N}/u.test(bare)) || /\d\.\d+\.\d/.test(bare) ||
        /[.+#&_@]/.test(bare),
      capitalised: /^\p{Lu}/u.test(bare),
      initial: lineStart || sentenceStart,
      numeric: numbers.some((n) => start < n.unitEnd && end > n.start) || !/\p{L}|\d\.\d+\.\d/u.test(bare),
    });
  }
  return tokens;
}

/**
 * Sentences of a normalised text, as spans. When it is unclear that a
 * statement has ended it is kept whole, so a claim is never cut loose from the
 * words that introduce it: a full stop does not end a sentence after an
 * abbreviation or a single letter, inside an ellipsis, or before a small
 * letter, and a single line break does not end one either (a blank line does).
 */
export function sentenceSpans(text: string, abbreviations: string[] = []): { start: number; end: number }[] {
  const short = new Set([...ABBREVIATIONS, ...abbreviations.map(termKey)]);
  const spans: { start: number; end: number }[] = [];
  let start = 0;
  for (const match of text.matchAll(/[.!?]+["')\]]*(?=\s)|\n{2,}/g)) {
    if (match[0].startsWith(".")) {
      const word = /[\p{L}.]+$/u.exec(text.slice(start, match.index))?.[0] ?? "";
      const next = text.slice(match.index! + match[0].length).trimStart();
      if (short.has(termKey(word)) || /^\p{L}$/u.test(word) || match[0].startsWith("..") || /^\p{Ll}/u.test(next)) continue;
    }
    const end = match.index! + match[0].length;
    if (text.slice(start, end).trim() !== "") spans.push({ start, end });
    start = end;
  }
  if (text.slice(start).trim() !== "") spans.push({ start, end: text.length });
  return spans;
}

interface ToolIndex {
  single: ReadonlySet<string>;
  /** Multi-word names by the key of their first word. */
  phrases: ReadonlyMap<string, string[][]>;
  capitalisedOnly: ReadonlySet<string>;
}

const toolIndexCache = new WeakMap<TermRules, ToolIndex>();
function toolIndex(rules: TermRules): ToolIndex {
  const cached = toolIndexCache.get(rules);
  if (cached) return cached;
  const single = new Set<string>();
  const phrases = new Map<string, string[][]>();
  for (const name of rules.knownTools ?? []) {
    const keys = tokenise(name).map((token) => token.key);
    if (keys.length === 1) single.add(keys[0]);
    else if (keys.length > 1) phrases.set(keys[0], [...(phrases.get(keys[0]) ?? []), keys]);
  }
  const index: ToolIndex = { single, phrases, capitalisedOnly: new Set(rules.capitalisedOnly.map(termKey)) };
  toolIndexCache.set(rules, index);
  return index;
}

/** Positions of the tokens that spell a known tool, in any case. */
function knownToolTokens(text: string, tokens: Token[], rules: TermRules): Set<number> {
  const tools = toolIndex(rules);
  const found = new Set<number>();
  tokens.forEach((token, i) => {
    if (tools.single.has(token.key) && (token.capitalised || !tools.capitalisedOnly.has(token.key))) found.add(i);
    for (const phrase of tools.phrases.get(token.key) ?? []) {
      const matches = phrase.every((key, k) => {
        const part = tokens[i + k];
        return part?.key === key && (k === 0 || /^[\s-]*$/.test(text.slice(tokens[i + k - 1].end, part.start)));
      });
      if (matches) phrase.forEach((_, k) => found.add(i + k));
    }
  });
  return found;
}

/** Most hyphen-joined parts read as one name. */
const MAX_JOINED_PARTS = 12;

/**
 * Names written with hyphens inside them (`terra-form`, `quill-board`), as one
 * term each, by the position of their first token. `isName` decides on the
 * parts run together.
 */
function hyphenJoinedNames(text: string, tokens: Token[], isName: (joined: Token) => boolean): Map<number, { token: Token; last: number }> {
  const found = new Map<number, { token: Token; last: number }>();
  const joinsNext = (i: number) => i + 1 < tokens.length && text.slice(tokens[i].end, tokens[i + 1].start) === "-";
  for (let first = 0; first < tokens.length; first++) {
    let end = first;
    while (joinsNext(end) && end - first + 1 < MAX_JOINED_PARTS) end += 1;
    for (let last = end; last > first; last--) {
      const token: Token = {
        ...tokens[first],
        text: text.slice(tokens[first].start, tokens[last].end),
        key: tokens.slice(first, last + 1).map((part) => part.key).join(""),
        end: tokens[last].end,
        strong: true,
        numeric: false,
      };
      if (!isName(token)) continue;
      found.set(first, { token, last });
      first = last;
      break;
    }
  }
  return found;
}

function toTerm({ text, key, index, start, end, strong }: Token): Term {
  return { text, key, index, start, end, strong };
}

export interface TermOptions {
  /** Check a plain capitalised first word too (headings, technology lines). */
  includeInitial?: boolean;
  /** Keys to catch in any case and position, e.g. the job description's names. */
  watch?: ReadonlySet<string>;
  /** Keys to catch when a sentence starts with them. */
  watchInitial?: ReadonlySet<string>;
}

/** Terms that need a source: names, acronyms and tools, plus anything on a watch list. */
export function extractTerms(text: string, rules: TermRules, options: TermOptions = {}): Term[] {
  const exempt = new Set(rules.exempt.map(termKey));
  const canonical = aliasLookup(rules.aliases);
  const tokens = tokenise(text);
  const normalised = normaliseText(text);
  const tools = knownToolTokens(normalised, tokens, rules);
  const { single, capitalisedOnly } = toolIndex(rules);
  const joined = hyphenJoinedNames(normalised, tokens, ({ key, capitalised }) =>
    !exempt.has(key) &&
    ((single.has(key) && (capitalised || !capitalisedOnly.has(key))) || hasKey(options.watch, canonical(key)))
  );
  const inJoined = new Set([...joined].flatMap(([first, { last }]) => tokens.slice(first, last + 1)));
  return tokens
    .map((token, i) => joined.get(i)?.token ?? token)
    .filter((token, i) => {
      if (joined.has(i)) return true;
      if (inJoined.has(token)) return false;
      if (token.numeric || exempt.has(token.key)) return false;
      if (tools.has(i)) return true;
      if (token.strong || (token.capitalised && (!token.initial || options.includeInitial))) return true;
      const key = canonical(token.key);
      return hasKey(options.watch, key) || (token.capitalised && hasKey(options.watchInitial, key));
    })
    .map(toTerm);
}

/** Exact key or its plain plural/singular. */
function hasKey(keys: ReadonlySet<string> | undefined, key: string): boolean {
  if (!keys) return false;
  return keys.has(key) || keys.has(`${key}s`) || (key.length > 3 && key.endsWith("s") && keys.has(key.slice(0, -1)));
}

/** Map single-word aliases to the first name in their group. */
function aliasLookup(aliases: string[][]): (key: string) => string {
  const map = new Map<string, string>();
  for (const group of aliases) {
    for (const name of group) if (!/\s/.test(name)) map.set(termKey(name), termKey(group[0]));
  }
  return (key) => map.get(key) ?? key;
}

export interface TermSupport {
  has(key: string): boolean;
  /** True when the words of `phrase` appear next to each other. */
  hasPhrase(phrase: string): boolean;
}

/** Everything a set of source texts can vouch for. */
export function buildSupport(texts: string[], rules: TermRules): TermSupport {
  const canonical = aliasLookup(rules.aliases);
  const sequences = texts.map((text) => tokenise(text).map((token) => canonical(token.key)));
  const keys = new Set<string>();
  for (const sequence of sequences) {
    sequence.forEach((key, i) => {
      keys.add(key);
      // `Type Script` and `SOC 2` vouch for `TypeScript` and `SOC2`.
      if (i > 0) keys.add(sequence[i - 1] + key);
    });
  }
  const phraseKeys = (phrase: string) => tokenise(phrase).map((token) => canonical(token.key));
  const contains = (wanted: string[]) =>
    wanted.length > 0 &&
    sequences.some((sequence) =>
      sequence.some((_, at) => wanted.every((key, i) => at + i < sequence.length && hasKey(new Set([sequence[at + i]]), key)))
    );
  for (const group of rules.aliases) {
    const names = group.map(phraseKeys);
    if (names.some(contains)) names.flat().forEach((key) => keys.add(key));
  }
  return {
    has: (key) => hasKey(keys, canonical(key)),
    hasPhrase: (phrase) => {
      const wanted = phraseKeys(phrase);
      return contains(wanted) || hasKey(keys, wanted.join(""));
    },
  };
}

/**
 * Names in a job description, as keys to look for in any case. Leaves out words
 * the text also uses in lower case, words listed as `capitalisedOnly`, and
 * plain words in heading lines, since those are ordinary vocabulary.
 */
export function extractJobTerms(text: string, rules: TermRules): Set<string> {
  const canonical = aliasLookup(rules.aliases);
  const skip = new Set([...rules.exempt, ...rules.capitalisedOnly].map(termKey));
  const lines = normaliseText(text).split("\n").map((line) => ({ line, tokens: tokenise(line) }));
  const lowercase = new Set(
    lines.flatMap(({ tokens }) => tokens.filter((t) => t.text === t.text.toLowerCase() && !t.strong).map((t) => t.key))
  );
  const keys = new Set<string>();
  for (const { line, tokens } of lines) {
    const heading = /:\s*\**$|^\s*#|^\s*\*\*[^*]+\*\*\s*$/.test(line) || (tokens.length > 1 && !/[\p{Ll},/]/u.test(line));
    const tools = knownToolTokens(line, tokens, rules);
    tokens.forEach((token, i) => {
      if (tools.has(i) && !token.numeric) keys.add(canonical(token.key));
    });
    for (const token of tokens) {
      if (token.numeric || skip.has(token.key) || lowercase.has(token.key)) continue;
      const plain = !token.strong || /^\p{Lu}+$/u.test(token.text);
      if (heading && plain) continue;
      const rest = line.slice(token.end);
      const listed = /^[\s.*]*$|^(?:,\s*|\/|\s+(?:and|or|&)\s+)\p{Lu}/u.test(rest);
      const alone = tokens.length === 1;
      if (token.strong || (token.capitalised && (!token.initial || alone || (listed && tokens.length > 1)))) {
        keys.add(canonical(token.key));
      }
    }
  }
  return keys;
}

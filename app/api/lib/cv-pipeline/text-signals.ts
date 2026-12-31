/**
 * Pure text extraction for the code check: numbers, years, hedges and named
 * terms, normalised so that differently written claims can be compared.
 *
 * Bias: when a comparison is unclear these functions report "no match". A
 * false alarm costs one revision; a miss ships an untrue claim.
 */

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

const VULGAR_FRACTIONS: Record<string, string> = { "½": "1/2", "⅓": "1/3", "⅔": "2/3", "¼": "1/4", "¾": "3/4" };

/** Straight quotes, plain spaces and hyphens, no invisible characters. Idempotent; keeps em and en dashes. */
export function normaliseText(text: string): string {
  return text
    .replace(/[½⅓⅔¼¾]/g, (char) => ` ${VULGAR_FRACTIONS[char]}`)
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "")
    .replace(/[\u2018\u2019\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2010\u2011\u2212]/g, "-")
    .replace(/[\u223C\u2248]/g, "~");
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
    return new RegExp(source, `iu${flags}`);
  } catch {
    return new RegExp(source, `i${flags}`);
  }
}

/** Pattern source for a phrase: whole words, any spacing or hyphens between them. */
export function phrasePattern(phrase: string): string {
  const words = normaliseText(phrase).trim().split(/[\s-]+/).map(escapeRegExp);
  return `(?<![\\p{L}\\p{N}])${words.join("[\\s-]+")}(?![\\p{L}\\p{N}])`;
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

export type NumberUnit =
  | "plain" | "percent" | "usd" | "eur" | "gbp" | "times"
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
}

const SCALES: Record<string, number> = {
  k: 1e3, m: 1e6, mm: 1e6, mn: 1e6, bn: 1e9, tn: 1e12,
  hundred: 100, thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12, dozen: 12,
};
const CURRENCY_SIGNS: Record<string, NumberUnit> = { "US$": "usd", $: "usd", "€": "eur", "£": "gbp" };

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

/** Unit sign, multiplier, currency word and unit of measure right after a number. */
function readUnit(text: string, from: number): { unit?: NumberUnit; end: number; measure?: string; unitEnd: number } {
  let end = from;
  let unit: NumberUnit | undefined;
  const rest = text.slice(from);
  const sign =
    /^(?:\s?%|[\s-]?(?:percent|per cent|pct)\b|[\s-]percentage[\s-]points?\b|\s?pp\b)/i.exec(rest) ??
    /^(?:x\b|\s?×|[\s-]?fold\b|\s+times\b)/i.exec(rest) ??
    /^\s?(?:USD|EUR|GBP|dollars?|euros?|pounds?)\b/i.exec(rest);
  if (sign) {
    end += sign[0].length;
    const word = sign[0].trim().toLowerCase();
    if (/^(?:usd|dollar)/.test(word)) unit = "usd";
    else if (/^eur/.test(word)) unit = "eur";
    else if (/^(?:gbp|pound)/.test(word)) unit = "gbp";
    else unit = /^(?:x|×|-?fold|times)/.test(word) ? "times" : "percent";
    return { unit, end, unitEnd: end };
  }
  const measured = /^\+?[\s-]?(?:(?:business|working|calendar|full|consecutive|straight)\s)?([a-z]+)\b/i.exec(rest);
  const measure = measured ? canonicalMeasure(measured[1]) : undefined;
  return { end, measure, unitEnd: measure && measured ? end + measured[0].length : end };
}

function signal(text: string, start: number, end: number, unitEnd: number, reading: NumberReading, extra: Partial<NumberSignal> = {}): NumberSignal {
  return {
    raw: text.slice(start, end).trim(),
    start, end, unitEnd,
    readings: [reading],
    isYear: false,
    wordOrdinal: false,
    continuesRange: false,
    ...extra,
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
  /(?:(US\$|[$€£])\s?|(?<![\p{L}\p{N}_$€£]|\d\.|(?<![\p{L}\p{N}])\p{L}+-))(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?!\d|\.\d)/gu;

function scanDigits(text: string, taken: NumberSignal[]): NumberSignal[] {
  const found: NumberSignal[] = [];
  for (const match of text.matchAll(DIGITS)) {
    const start = match.index!;
    if (taken.some((t) => start < t.end && start + match[0].length > t.start)) continue;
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
    } else if (attached && !/^(?:x|fold|percent|pct|pp|usd|eur|gbp)$/.test(attachedLower) && !canonicalMeasure(attached)) {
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
      unit === "plain" && !after.measure && text[end] !== "+";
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

function scanWords(text: string, taken: NumberSignal[]): NumberSignal[] {
  const words: Word[] = [...text.matchAll(/[a-z]+/gi)].map((m) => ({
    text: m[0].toLowerCase(), start: m.index!, end: m.index! + m[0].length,
  }));
  const found: NumberSignal[] = [];
  const add = (from: number, to: number, reading: NumberReading, extra?: Partial<NumberSignal>) =>
    found.push(signal(text, words[from].start, words[to].end, words[to].end, reading, extra));

  for (let i = 0; i < words.length; i++) {
    const { text: word, start } = words[i];
    if (taken.some((t) => start >= t.start && start < t.unitEnd)) continue;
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
    if (fraction !== undefined && !isParty && /^(?:a|one|two|three)$/.test(word)) {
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
    found.push(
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
    const [a] = left.readings;
    const [b] = right.readings;
    const rangeUnits: NumberUnit[] = ["plain", "percent", "usd", "eur", "gbp", "times"];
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

/** Same quantity: value, unit and unit of measure all agree in at least one reading. */
export function numbersMatch(a: NumberSignal, b: NumberSignal): boolean {
  if (a.isYear !== b.isYear) return false; // `2,019 users` is not the year 2019.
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
  /** Short forms whose full stop does not end the sentence a hedge stands in: `Est. $120K`. */
  abbreviations?: string[];
  /** How a hedge reaches the quantities joined to the one it stands before ("an estimated $40K a year and $20K a quarter"). */
  coordination?: {
    /** Words that join two quantities. */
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

/** Hedge classes attached to `numbers[index]`. `text` must already be normalised. */
export function hedgeClassesFor(text: string, numbers: NumberSignal[], index: number, config: HedgeConfig): Set<string> {
  const number = numbers[index];
  if (number.continuesRange && index > 0) {
    return new Set([
      ...hedgeClassesFor(text, numbers, index - 1, config),
      ...hedgesAround(text, numbers, index, config),
    ]);
  }
  return hedgesAround(text, numbers, index, config);
}

function hedgesAround(text: string, numbers: NumberSignal[], index: number, config: HedgeConfig): Set<string> {
  const number = numbers[index];
  const from = numbers[index - 1]?.unitEnd ?? 0;
  const sentence = text.slice(from, number.start).split(/[.!?;](?=\s)|\n/).pop() ?? "";
  const ignored = config.ignore.map((phrase) => ({ phrase }));
  const phrases = (pick: (c: HedgeClass) => string[]) => [
    ...ignored,
    ...config.classes.flatMap((c) => pick(c).map((phrase) => ({ phrase, classId: c.id }))),
  ];
  const classes = consume(lastTokens(sentence, config.windowTokens), phrases((c) => c.before));
  for (const id of consume(lastTokens(sentence, config.wideWindowTokens), phrases((c) => c.wide ?? []))) classes.add(id);

  const until = numbers[index + 1]?.start ?? text.length;
  const following = text.slice(number.end, until).split(/[.!?;](?=\s|$)|\n/)[0];
  const plus = config.classes.find((c) => c.after.includes("+"));
  if (plus && (text[number.end] === "+" || text[number.unitEnd] === "+")) classes.add(plus.id);
  const afterWords = following.trim().split(/\s+/).slice(0, config.afterWindowTokens).join(" ");
  for (const id of consume(afterWords, phrases((c) => c.after.filter((p) => p !== "+")))) classes.add(id);
  return classes;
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
  return tokenise(text)
    .filter((token) => {
      if (token.numeric || exempt.has(token.key)) return false;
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

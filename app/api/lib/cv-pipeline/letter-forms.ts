/**
 * The letter's greeting and closing are the two printed lines the writer
 * produces that cite no fact and that the verify step is not asked about. So
 * they are held to a closed form: anything else is replaced by the default,
 * and a claim about the candidate cannot be printed there.
 */
import { getEnvBoundedInt, getEnvString } from "../../../../lib/env";
import { toPrintableText } from "./printable";
import type { DraftLetter } from "./types";

export interface LetterForms {
  /** Closings as they print. The first is the default. */
  closings: string[];
  /** Words a greeting may open with. The first opens the default greeting. */
  openings: string[];
  /** Who a greeting may address when it names no person or company. The first is in the default greeting. */
  addressees: string[];
  /** Titles that may stand before a name, written without a full stop. May be empty. */
  titles: string[];
  /** Most words a person's name in a greeting may have, the title not counted. */
  maxNameWords: number;
}

const LIST_SEPARATOR = "|";
const DEFAULT_CLOSINGS = "Sincerely,|Kind regards,|Best regards,|Warm regards,|Regards,|Best,|Yours sincerely,|Yours truly,|Yours faithfully,|Thank you,|Thanks,";
const DEFAULT_OPENINGS = "Dear|Hello|Hi";
const DEFAULT_ADDRESSEES = "Hiring Team|Hiring Manager|Team|Recruiting Team|Talent Team";
const DEFAULT_TITLES = "Mr|Mrs|Ms|Mx|Dr|Prof";
const DEFAULT_MAX_NAME_WORDS = 4;
const MAX_NAME_WORDS_LIMIT = 10;

/** One line of text: runs of whitespace become a single space. */
function tidy(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Entries of a `|`-separated setting. Throws, naming the variable and not its value, when a required list is empty or an entry could not be printed. */
function entries(key: string, fallback: string, required: boolean): string[] {
  const list = (getEnvString(key, fallback) ?? fallback).split(LIST_SEPARATOR).map(tidy).filter((entry) => entry !== "");
  if (required && list.length === 0) throw new Error(`${key} is set but names no entry`);
  try {
    toPrintableText(list);
  } catch {
    throw new Error(`${key} has an entry that cannot be printed`);
  }
  return list;
}

export function getLetterForms(): LetterForms {
  return {
    closings: entries("CV_LETTER_CLOSINGS", DEFAULT_CLOSINGS, true),
    openings: entries("CV_LETTER_GREETING_OPENINGS", DEFAULT_OPENINGS, true),
    addressees: entries("CV_LETTER_GENERIC_ADDRESSEES", DEFAULT_ADDRESSEES, true),
    titles: entries("CV_LETTER_TITLES", DEFAULT_TITLES, false),
    maxNameWords: getEnvBoundedInt("CV_LETTER_MAX_NAME_WORDS", DEFAULT_MAX_NAME_WORDS, 1, MAX_NAME_WORDS_LIMIT),
  };
}

/** Letters and digits only, lower-cased, single-spaced: how a closing is compared. */
function lettersOnly(text: string): string {
  return tidy(text.replace(/[^\p{L}\p{N}\s]/gu, " ")).toLowerCase();
}

const sameWords = (a: string, b: string): boolean => tidy(a).toLowerCase() === tidy(b).toLowerCase();

/** A greeting may end with one comma or colon. */
const GREETING_END = /[,:]$/u;
/** One word of a person's name: a capital, then letters, marks, apostrophes or hyphens. */
const NAME_WORD = /^\p{Lu}[\p{L}\p{M}'’-]*$/u;

/** A letter or digit at the end, or at the start, of a piece of text: what would make a name part of a longer word. */
const ENDS_IN_WORD = /[\p{L}\p{N}]$/u;
const STARTS_IN_WORD = /^[\p{L}\p{N}]/u;
/** UTF-16 units that hold any one character, so a slice this long shows the whole character next to a name. */
const ONE_CHARACTER = 2;

/**
 * True when `name` stands in `text` as whole words, in the same case: at some
 * place where it occurs, neither the character before it nor the one after it
 * is a letter or a digit. Plain search, so nothing in the name is a pattern.
 */
function occursIn(text: string, name: string): boolean {
  if (name === "") return false;
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    const end = at + name.length;
    const before = text.slice(Math.max(0, at - ONE_CHARACTER), at);
    const after = text.slice(end, end + ONE_CHARACTER);
    if (!ENDS_IN_WORD.test(before) && !STARTS_IN_WORD.test(after)) return true;
  }
  return false;
}

export interface LetterRequest {
  company?: string;
  jobDescription: string;
}

function isAllowedAddressee(addressee: string, request: LetterRequest, forms: LetterForms): boolean {
  if (forms.addressees.some((generic) => sameWords(generic, addressee))) return true;
  const company = tidy(request.company ?? "");
  if (company !== "") {
    if (sameWords(company, addressee)) return true;
    if (forms.addressees.some((generic) => sameWords(`${company} ${generic}`, addressee))) return true;
  }
  // A person: an optional title, then a name that the posting itself gives.
  const words = addressee.split(" ");
  const first = words[0].replace(/\.$/u, "");
  const name = forms.titles.some((title) => sameWords(title, first)) ? words.slice(1) : words;
  return name.length > 0 && name.length <= forms.maxNameWords && name.every((word) => NAME_WORD.test(word)) && occursIn(request.jobDescription, name.join(" "));
}

function isAllowedGreeting(greeting: string, request: LetterRequest, forms: LetterForms): boolean {
  const [opening, ...rest] = greeting.replace(GREETING_END, "").split(" ");
  if (!forms.openings.some((word) => sameWords(word, opening))) return false;
  return rest.length > 0 && isAllowedAddressee(rest.join(" "), request, forms);
}

export type LetterFormField = "greeting" | "closing";

/**
 * The letter with its greeting and closing in closed form; `replaced` lists
 * the ones that were not and now hold the default.
 *
 * - Closing: the configured closing with the same letters, whatever the case
 *   or punctuation, printed as configured; otherwise the first configured one.
 * - Greeting: a configured opening word, then a configured addressee, the
 *   request's company (alone or followed by a configured addressee), or a
 *   person's name of at most the configured number of words that stands in
 *   the job description, with an optional configured title; it may end with a
 *   comma or colon. Otherwise the first
 *   opening and the first addressee.
 */
export function closeLetterForms(letter: DraftLetter, request: LetterRequest, forms: LetterForms): { letter: DraftLetter; replaced: LetterFormField[] } {
  const replaced: LetterFormField[] = [];
  let greeting = tidy(letter.greeting);
  if (!isAllowedGreeting(greeting, request, forms)) {
    greeting = `${forms.openings[0]} ${forms.addressees[0]},`;
    replaced.push("greeting");
  }
  const written = lettersOnly(letter.closing);
  let closing = forms.closings.find((known) => lettersOnly(known) === written);
  if (closing === undefined) {
    closing = forms.closings[0];
    replaced.push("closing");
  }
  return { letter: { ...letter, greeting, closing }, replaced };
}

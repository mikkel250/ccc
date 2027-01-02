/**
 * Loads the public word lists and patterns behind `checkDraft` from
 * `config/cv/*.json`. Load once and pass the result in; `checkDraft` does no I/O.
 *
 * Every pattern is screened by `unsafePatternReason` before it is compiled, so
 * a pattern that could stall the process is a load error. The error names the
 * file and the entry id, never the pattern.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { getEnvNumber, getEnvString } from "../../../../lib/env";
import { ServiceError } from "../errors";
import { compilePattern, unsafePatternReason, type UnsafePatternReason } from "./text-signals";
import type { HedgeClass, HedgeConfig, TermRules } from "./text-signals";
import type { BannedRule } from "./types";

export interface StatusClass {
  id: string;
  label: string;
  terms: string[];
}

export interface AbsoluteRule {
  id: string;
  /** Rules sharing an id are the same absolute. A `noun` group makes the noun part of the claim. */
  pattern: string;
}

export interface ConditionalTopic {
  id: string;
  label: string;
  /** Pattern that recognises the topic in a draft. */
  mention: string;
  /** Pattern the job description must match for the topic to be allowed. */
  jobPattern: string;
  /** Plan field that must also be true. */
  planFlag?: "jdAsksForAiCoding";
}

export interface CheckConfig {
  bannedPhrases: BannedRule[];
  terms: TermRules & {
    /** Words allowed in a greeting or closing. */
    salutation: string[];
  };
  qualifiers: {
    hedges: HedgeConfig;
    status: StatusClass[];
    /** Words that deny what follows them. They only keep a line from being shortened (`mayShorten`). */
    negations: string[];
    /**
     * Words of an absolute or a status that the verifier is told about and no other list here covers.
     * Like `negations`, they only keep a line from being shortened: no check refuses a line for one.
     */
    keptWords: string[];
  };
  absolutes: AbsoluteRule[];
  /** Characters a printed string may use besides tab, printable ASCII and Latin letters. */
  characters: string[];
  conditionalTopics: ConditionalTopic[];
  /** From the environment at load time, not from the JSON files. */
  limits: CheckLimits;
}

/** Bounds on what the configured patterns are and what they are run over. */
export interface CheckLimits {
  /** Longest pattern source accepted from a config file or the pack manifest. */
  maxPatternChars: number;
  /** Longest single piece of draft or fact text handed to a pattern. */
  maxTextChars: number;
  /** Longest job description or research text handed to a pattern. */
  maxSourceChars: number;
}

const DEFAULT_MAX_PATTERN_CHARS = 1000;
const DEFAULT_MAX_TEXT_CHARS = 4000;
const DEFAULT_MAX_SOURCE_CHARS = 100_000;

export function getCheckConfigDir(): string {
  return getEnvString("CV_CHECK_CONFIG_DIR", "config/cv")!;
}

export function getCheckLimits(): CheckLimits {
  const atLeastOne = (key: string, fallback: number) => Math.max(1, getEnvNumber(key, fallback));
  return {
    maxPatternChars: atLeastOne("CV_CHECK_MAX_PATTERN_CHARS", DEFAULT_MAX_PATTERN_CHARS),
    maxTextChars: atLeastOne("CV_CHECK_MAX_TEXT_CHARS", DEFAULT_MAX_TEXT_CHARS),
    maxSourceChars: atLeastOne("CV_CHECK_MAX_SOURCE_CHARS", DEFAULT_MAX_SOURCE_CHARS),
  };
}

type Json = Record<string, unknown>;

function fail(where: string, expected: string): never {
  throw new ServiceError(`CV check config ${where} must be ${expected}`);
}
function asObject(value: unknown, where: string): Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(where, "an object");
  return Object.fromEntries(Object.entries(value));
}
function asList<T>(value: unknown, where: string, item: (value: unknown, where: string) => T): T[] {
  if (!Array.isArray(value)) fail(where, "a list");
  return value.map((entry: unknown, i) => item(entry, `${where}[${i}]`));
}
function asText(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(where, "non-empty text");
  return value;
}
function asCount(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) fail(where, "a positive whole number");
  return value;
}
const UNSAFE_PATTERN: Record<UnsafePatternReason, string> = {
  too_long: "too long (see CV_CHECK_MAX_PATTERN_CHARS)",
  backreference: "unsafe: it uses a backreference",
  nested_quantifier: "unsafe: it repeats a group that already repeats without a limit",
};

/** Read one pattern of the entry `id` in `file`. Screened first, compiled second, never run here. */
function asPattern(value: unknown, where: string, entry: { file: string; id: string; maxChars: number }): string {
  const source = asText(value, where);
  const field = where.slice(where.lastIndexOf(".") + 1);
  const reject = (problem: string): never => {
    throw new ServiceError(`CV check config ${entry.file} entry "${entry.id}": ${field} is ${problem}`);
  };
  const unsafe = unsafePatternReason(source, entry.maxChars);
  if (unsafe !== undefined) reject(UNSAFE_PATTERN[unsafe]);
  try {
    compilePattern(source);
  } catch {
    reject("not a valid regular expression");
  }
  return source;
}
function asCharacter(value: unknown, where: string): string {
  if (typeof value !== "string" || [...value].length !== 1) fail(where, "a single character");
  return value;
}
const asTexts = (value: unknown, where: string) => asList(value, where, asText);

function parseHedgeClass(value: unknown, where: string): HedgeClass {
  const o = asObject(value, where);
  return {
    id: asText(o.id, `${where}.id`),
    label: asText(o.label, `${where}.label`),
    before: asTexts(o.before, `${where}.before`),
    after: asTexts(o.after, `${where}.after`),
    wide: o.wide === undefined ? [] : asTexts(o.wide, `${where}.wide`),
    changesValue: o.changesValue === true,
    durationWords: o.durationWords === undefined ? [] : asTexts(o.durationWords, `${where}.durationWords`),
  };
}

function parseTopic(value: unknown, where: string, maxChars: number): ConditionalTopic {
  const o = asObject(value, where);
  const id = asText(o.id, `${where}.id`);
  const entry = { file: "conditional-topics.json", id, maxChars };
  const topic: ConditionalTopic = {
    id,
    label: asText(o.label, `${where}.label`),
    mention: asPattern(o.mention, `${where}.mention`, entry),
    jobPattern: asPattern(o.jobPattern, `${where}.jobPattern`, entry),
  };
  if (o.planFlag === undefined) return topic;
  if (o.planFlag !== "jdAsksForAiCoding") fail(`${where}.planFlag`, '"jdAsksForAiCoding"');
  return { ...topic, planFlag: o.planFlag };
}

async function readJson(dir: string, file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(join(dir, file), "utf8"));
  } catch (cause) {
    throw new ServiceError(`CV check config ${file} is missing or is not valid JSON`, { cause });
  }
}

export async function loadCheckConfig(dir: string = getCheckConfigDir()): Promise<CheckConfig> {
  const [phrases, terms, qualifiers, absolutes, topics, tools, characters] = await Promise.all(
    [
      "banned-phrases.json", "exempt-terms.json", "qualifiers.json", "absolutes.json", "conditional-topics.json",
      "known-tools.json", "characters.json",
    ].map((file) => readJson(dir, file))
  );
  const limits = getCheckLimits();
  const maxChars = limits.maxPatternChars;
  const t = asObject(terms, "exempt-terms.json");
  const q = asObject(qualifiers, "qualifiers.json");
  const h = asObject(q.hedges, "qualifiers.json hedges");
  const coordination = h.coordination === undefined ? undefined : asObject(h.coordination, "qualifiers.json coordination");
  return {
    limits,
    characters: asList(characters, "characters.json", asCharacter),
    bannedPhrases: asList(phrases, "banned-phrases.json", (value, where) => {
      const o = asObject(value, where);
      const id = asText(o.id, `${where}.id`);
      return {
        id,
        kind: "phrase" as const,
        pattern: asPattern(o.pattern, `${where}.pattern`, { file: "banned-phrases.json", id, maxChars }),
        reason: asText(o.reason, `${where}.reason`),
      };
    }),
    terms: {
      exempt: asTexts(t.exempt, "exempt-terms.json exempt"),
      capitalisedOnly: asTexts(t.capitalisedOnly, "exempt-terms.json capitalisedOnly"),
      salutation: asTexts(t.salutation, "exempt-terms.json salutation"),
      aliases: asList(t.aliases, "exempt-terms.json aliases", asTexts),
      abbreviations: t.abbreviations === undefined ? [] : asTexts(t.abbreviations, "exempt-terms.json abbreviations"),
      knownTools: asTexts(tools, "known-tools.json"),
    },
    qualifiers: {
      hedges: {
        windowTokens: asCount(h.windowTokens, "qualifiers.json windowTokens"),
        wideWindowTokens: asCount(h.wideWindowTokens, "qualifiers.json wideWindowTokens"),
        afterWindowTokens: asCount(h.afterWindowTokens, "qualifiers.json afterWindowTokens"),
        ignore: asTexts(h.ignore, "qualifiers.json ignore"),
        precise: h.precise === undefined ? [] : asTexts(h.precise, "qualifiers.json precise"),
        abbreviations: h.abbreviations === undefined ? [] : asTexts(h.abbreviations, "qualifiers.json abbreviations"),
        ...(coordination === undefined
          ? {}
          : {
              coordination: {
                joiners: asTexts(coordination.joiners, "qualifiers.json coordination.joiners"),
                fillers: asTexts(coordination.fillers, "qualifiers.json coordination.fillers"),
              },
            }),
        classes: asList(h.classes, "qualifiers.json classes", parseHedgeClass),
      },
      status: asList(q.status, "qualifiers.json status", (value, where) => {
        const o = asObject(value, where);
        return {
          id: asText(o.id, `${where}.id`),
          label: asText(o.label, `${where}.label`),
          terms: asTexts(o.terms, `${where}.terms`),
        };
      }),
      negations: asTexts(q.negations, "qualifiers.json negations"),
      keptWords: asTexts(q.keptWords, "qualifiers.json keptWords"),
    },
    absolutes: asList(absolutes, "absolutes.json", (value, where) => {
      const o = asObject(value, where);
      const id = asText(o.id, `${where}.id`);
      return { id, pattern: asPattern(o.pattern, `${where}.pattern`, { file: "absolutes.json", id, maxChars }) };
    }),
    conditionalTopics: asList(topics, "conditional-topics.json", (value, where) => parseTopic(value, where, maxChars)),
  };
}

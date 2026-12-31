/**
 * Loads the public word lists and patterns behind `checkDraft` from
 * `config/cv/*.json`. Load once and pass the result in; `checkDraft` does no I/O.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { getEnvNumber, getEnvString } from "../../../../lib/env";
import { ServiceError } from "../errors";
import { compilePattern } from "./text-signals";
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
  qualifiers: { hedges: HedgeConfig; status: StatusClass[] };
  absolutes: AbsoluteRule[];
  conditionalTopics: ConditionalTopic[];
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
function asPattern(value: unknown, where: string): string {
  const source = asText(value, where);
  try {
    compilePattern(source);
  } catch {
    fail(where, "a valid regular expression");
  }
  return source;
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

function parseTopic(value: unknown, where: string): ConditionalTopic {
  const o = asObject(value, where);
  const topic: ConditionalTopic = {
    id: asText(o.id, `${where}.id`),
    label: asText(o.label, `${where}.label`),
    mention: asPattern(o.mention, `${where}.mention`),
    jobPattern: asPattern(o.jobPattern, `${where}.jobPattern`),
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
  const [phrases, terms, qualifiers, absolutes, topics] = await Promise.all(
    ["banned-phrases.json", "exempt-terms.json", "qualifiers.json", "absolutes.json", "conditional-topics.json"].map(
      (file) => readJson(dir, file)
    )
  );
  const t = asObject(terms, "exempt-terms.json");
  const q = asObject(qualifiers, "qualifiers.json");
  const h = asObject(q.hedges, "qualifiers.json hedges");
  return {
    bannedPhrases: asList(phrases, "banned-phrases.json", (value, where) => {
      const o = asObject(value, where);
      return {
        id: asText(o.id, `${where}.id`),
        kind: "phrase" as const,
        pattern: asPattern(o.pattern, `${where}.pattern`),
        reason: asText(o.reason, `${where}.reason`),
      };
    }),
    terms: {
      exempt: asTexts(t.exempt, "exempt-terms.json exempt"),
      capitalisedOnly: asTexts(t.capitalisedOnly, "exempt-terms.json capitalisedOnly"),
      salutation: asTexts(t.salutation, "exempt-terms.json salutation"),
      aliases: asList(t.aliases, "exempt-terms.json aliases", asTexts),
    },
    qualifiers: {
      hedges: {
        windowTokens: asCount(h.windowTokens, "qualifiers.json windowTokens"),
        wideWindowTokens: asCount(h.wideWindowTokens, "qualifiers.json wideWindowTokens"),
        afterWindowTokens: asCount(h.afterWindowTokens, "qualifiers.json afterWindowTokens"),
        ignore: asTexts(h.ignore, "qualifiers.json ignore"),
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
    },
    absolutes: asList(absolutes, "absolutes.json", (value, where) => {
      const o = asObject(value, where);
      return { id: asText(o.id, `${where}.id`), pattern: asPattern(o.pattern, `${where}.pattern`) };
    }),
    conditionalTopics: asList(topics, "conditional-topics.json", parseTopic),
  };
}

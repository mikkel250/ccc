/**
 * Loads the private pack (`CV_PACK_DIR`) and turns it into citable facts.
 *
 * Ids: list positions are 0-based (`e0.s1.b2`). Doc facts are
 * `d.<slug>.<line>` when `pack.json` declares a slug for the file, otherwise
 * `d<n>.<line>` where `n` is the file's 1-based position among the fact files
 * in sorted order; `line` is the 1-based line number in the file. File and
 * folder names are private (they can name a client), so they never appear in
 * an id or an error. Errors name fields and positions only and drop the
 * original error, because it can hold a path or a piece of the file.
 *
 * Avoid sections: in a fact file or guide, every line under a heading that
 * matches the avoid pattern ("Don't say", "Claims to avoid", ...) goes to
 * `guides.avoid` instead of the facts. Putting a phrase in double quotes on
 * such a line BANS it: each non-empty quoted phrase becomes a `claim` rule,
 * matched on its letters and digits as whole words in any case
 * (`skeletonPattern`). A quoted single word also bans its plain inflections
 * (-s, -es, -ed, -ing, -ly). Exceptions, so a line can also recommend wording:
 * - The sentence or semicolon-delimited clause starts with Say, Use, Write,
 *   Prefer or Call it. Warnings (`Say "x", not "y"`) still ban the quote.
 * - The quote is followed by "is/are (always/also) safe, fine, ok, okay,
 *   correct, accurate or acceptable".
 * - The manifest lists the phrase under `notBanned` (whole phrase, any case).
 *
 * A rule from a fact file that the manifest ties to a role or project carries
 * that `scope` and applies only to draft lines citing a fact of it. Rules from
 * unscoped files, the guides and the manifest apply to every printed string.
 *
 * Client names: each `clientNames` entry is banned as written (a rule of kind
 * `client`) and gets one line on `guides.avoid`, so the models know it is
 * private. Only listed forms are banned by code: every short form of a name
 * needs its own entry.
 *
 * `supersedes` hides master facts a fact file replaces. A hidden skill group,
 * education line, certification or project heading also leaves `pack.skills`,
 * `pack.education`, `pack.certifications` and the role's `subroles`.
 */
import { promises as fs, type Dirent } from "node:fs";
import { join } from "node:path";
import { getEnvNumber, getEnvString } from "../../../../lib/env";
import { ServiceError } from "../errors";
import { getCheckLimits } from "./check-config";
import {
  compilePattern, escapeRegExp, normaliseText, sentenceSpans, skeletonPattern, squashedName, squashedPattern, unsafePatternReason,
} from "./text-signals";
import type { BannedRule, Fact, FactScope, Pack, PackExample, PackRole, PackSubrole } from "./types";

const DEFAULT_AVOID_HEADING_PATTERN =
  "(?:don't|do not|never)\\s+(?:say|copy|claim|use|mention)|claims?\\s+to\\s+avoid|(?:things|words|phrases|what)\\s+to\\s+avoid|^avoid\\b";
/** A line that is itself an instruction, wherever it stands. */
const AVOID_LINE = /(?:^|;\s*)(?:don't|do not|never)\s+(?:say|copy|claim|mention)\b/i;
/** Longest text treated as an unmarked heading such as `**Claims to avoid**`. */
const MAX_UNMARKED_HEADING_WORDS = 8;
const DEFAULT_MIN_SQUASHED_NAME_CHARS = 6;

export interface PackDocSource { file: string; text: string }

export interface PackSources {
  /** Parsed `master_cv.json`, not yet validated. */
  master: unknown;
  docs: PackDocSource[];
  guides: { voice: string; story: string };
  examples: PackExample[];
  /** Parsed `pack.json`, not yet validated. */
  manifest?: unknown;
}

export interface LoadPackOptions {
  extractDocxText: (docx: Buffer) => string | Promise<string>;
}

export function getCvPackDir(): string {
  return getEnvString("CV_PACK_DIR", "secrets/cv-pack")!;
}

function avoidHeadingPattern(): RegExp {
  const source = getEnvString("CV_PACK_AVOID_HEADING_PATTERN", DEFAULT_AVOID_HEADING_PATTERN)!;
  if (unsafePatternReason(source, getCheckLimits().maxPatternChars) !== undefined) {
    throw new ServiceError("CV_PACK_AVOID_HEADING_PATTERN is not a safe regular expression");
  }
  try {
    return new RegExp(source, "i");
  } catch {
    throw new ServiceError("CV_PACK_AVOID_HEADING_PATTERN is not a valid regular expression");
  }
}

// ---------------------------------------------------------------------------
// Validation (unknown keys in the master are tolerated; the manifest is strict)
// ---------------------------------------------------------------------------

type Json = Map<string, unknown>;

function asObject(value: unknown, where: string): Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ServiceError(`${where} must be an object`);
  }
  return new Map(Object.entries(value));
}
function asList(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw new ServiceError(`${where} must be a list`);
  return value;
}
function asText(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new ServiceError(`${where} must be non-empty text`);
  return value;
}
function optional<T>(value: unknown, parse: (value: unknown) => T): T | undefined {
  return value === undefined || value === null ? undefined : parse(value);
}
function textList(value: unknown, where: string): string[] {
  return asList(value, where).map((item, i) => asText(item, `${where}[${i}]`));
}

interface Manifest {
  docs: { file: string; slug?: string; scope?: string; supersedes: string[] }[];
  clientNames: string[];
  bannedClaims: { pattern: string; reason: string }[];
  notBanned: string[];
  referenceExample?: string;
  guides: { voice: string; story: string };
}

const DEFAULT_GUIDES = { voice: "writing_voice.md", story: "career_story.md" };

function rejectUnknownKeys(object: Json, allowed: string[], where: string): void {
  const position = [...object.keys()].findIndex((key) => !allowed.includes(key));
  // A misspelt key would silently switch a safeguard off. Name the options, not the key: it may be private.
  if (position >= 0) throw new ServiceError(`${where} has an unknown key (allowed: ${allowed.join(", ")})`);
}

function parseManifest(value: unknown): Manifest {
  const root = value === undefined ? new Map<string, unknown>() : asObject(value, "pack.json");
  rejectUnknownKeys(root, ["docs", "clientNames", "referenceExample", "bannedClaims", "notBanned", "guides"], "pack.json");
  const guides = optional(root.get("guides"), (v) => asObject(v, "pack.json guides")) ?? new Map<string, unknown>();
  rejectUnknownKeys(guides, ["voice", "story"], "pack.json guides");
  return {
    docs: (optional(root.get("docs"), (v) => asList(v, "pack.json docs")) ?? []).map((entry, i) => {
      const where = `pack.json docs[${i}]`;
      const doc = asObject(entry, where);
      rejectUnknownKeys(doc, ["file", "slug", "scope", "supersedes"], where);
      return {
        file: asText(doc.get("file"), `${where}.file`),
        slug: optional(doc.get("slug"), (v) => asText(v, `${where}.slug`)),
        scope: optional(doc.get("scope"), (v) => asText(v, `${where}.scope`)),
        supersedes: optional(doc.get("supersedes"), (v) => textList(v, `${where}.supersedes`)) ?? [],
      };
    }),
    clientNames: optional(root.get("clientNames"), (v) => textList(v, "pack.json clientNames")) ?? [],
    bannedClaims: (optional(root.get("bannedClaims"), (v) => asList(v, "pack.json bannedClaims")) ?? []).map((entry, i) => {
      const where = `pack.json bannedClaims[${i}]`;
      const claim = asObject(entry, where);
      const pattern = normaliseText(asText(claim.get("pattern"), `${where}.pattern`));
      // Screened before it is compiled or run; the pattern itself is private, so it is never quoted.
      if (unsafePatternReason(pattern, getCheckLimits().maxPatternChars) !== undefined) {
        throw new ServiceError(
          `${where}.pattern is not a safe regular expression (too long, a backreference, or a repeat inside a repeat)`
        );
      }
      try {
        compilePattern(pattern);
      } catch {
        throw new ServiceError(`${where}.pattern is not a valid regular expression`);
      }
      return { pattern, reason: asText(claim.get("reason"), `${where}.reason`) };
    }),
    notBanned: optional(root.get("notBanned"), (v) => textList(v, "pack.json notBanned")) ?? [],
    referenceExample: optional(root.get("referenceExample"), (v) => asText(v, "pack.json referenceExample")),
    guides: {
      voice: optional(guides.get("voice"), (v) => asText(v, "pack.json guides.voice")) ?? DEFAULT_GUIDES.voice,
      story: optional(guides.get("story"), (v) => asText(v, "pack.json guides.story")) ?? DEFAULT_GUIDES.story,
    },
  };
}

// ---------------------------------------------------------------------------
// Master CV
// ---------------------------------------------------------------------------

/** Dash separators become commas: `Engineer - Acme` -> `Engineer, Acme`. */
export function normaliseTitle(title: string): string {
  return title.replace(/\s*—\s*|\s+[-–]\s+/g, ", ").trim();
}

/** `Sep 2023 - May 2025` -> `2023 – 2025`. Text without a year is returned as is. */
export function deriveYears(dates: string): string {
  const years = dates.match(/\b(?:19|20)\d{2}\b/g);
  if (!years) return dates.trim();
  const first = years[0];
  if (/\b(?:present|current|now)\b/i.test(dates)) return `${first} – Present`;
  const last = years[years.length - 1];
  return first === last ? first : `${first} – ${last}`;
}

/** Split on commas outside brackets: `AWS (S3, Lambda), SQL` is two items. */
function splitSkillItems(items: string): string[] {
  return items.split(/,(?![^()]*\))/).map((item) => item.trim()).filter(Boolean);
}

type MasterParts = Pick<Pack, "name" | "contact" | "roles" | "sideProjects" | "skills" | "education" | "certifications" | "facts">;

function buildMaster(value: unknown): MasterParts {
  const at = (path: string) => `master_cv.json ${path}`;
  const root = asObject(value, "master_cv.json");
  const facts: Record<string, Fact> = {};
  const add = (id: string, scope: FactScope, kind: Fact["kind"], text: string, note?: string): string => {
    facts[id] = { id, scope, text, kind, ...(note ? { note } : {}) };
    return id;
  };
  const noteOf = (entry: Json, where: string) => optional(entry.get("note"), (v) => asText(v, `${where}.note`));
  const list = (key: string) => optional(root.get(key), (v) => asList(v, at(key))) ?? [];

  textList(root.get("summary"), at("summary")).forEach((text, i) => add(`sum${i}`, "global", "summary", text));

  const roles = asList(root.get("experience"), at("experience")).map((entry, i): PackRole => {
    const id = `e${i}`;
    const scope = `role:${id}`;
    const where = at(`experience[${i}]`);
    const role = asObject(entry, where);
    const note = noteOf(role, where);
    const blurb = optional(role.get("blurb"), (v) => asText(v, `${where}.blurb`));
    const blurbFactId = blurb === undefined ? undefined : add(`${id}.blurb`, scope, "blurb", blurb, note);
    const bullets = optional(role.get("bullets"), (v) => textList(v, `${where}.bullets`)) ?? [];
    const bulletIds = bullets.map((text, j) => add(`${id}.b${j}`, scope, "bullet", text, note));
    const subroles = (optional(role.get("subroles"), (v) => asList(v, `${where}.subroles`)) ?? []).map(
      (subEntry, k): PackSubrole => {
        const subId = `${id}.s${k}`;
        const subScope = `project:${subId}`;
        const subWhere = `${where}.subroles[${k}]`;
        const subrole = asObject(subEntry, subWhere);
        const ownNote = noteOf(subrole, subWhere);
        const notes = [note, ownNote].filter(Boolean).join("\n") || undefined;
        const heading = asText(subrole.get("heading"), `${subWhere}.heading`);
        return {
          id: subId,
          heading,
          ...(ownNote ? { note: ownNote } : {}),
          factIds: [
            add(`${subId}.h`, subScope, "heading", heading, notes),
            ...textList(subrole.get("bullets"), `${subWhere}.bullets`).map((text, j) =>
              add(`${subId}.b${j}`, subScope, "bullet", text, notes)
            ),
          ],
        };
      }
    );
    const dates = asText(role.get("dates"), `${where}.dates`);
    return {
      id,
      title: normaliseTitle(asText(role.get("title"), `${where}.title`)),
      location: optional(role.get("location"), (v) => asText(v, `${where}.location`)),
      dates,
      years: deriveYears(dates),
      blurbFactId,
      factIds: [...(blurbFactId ? [blurbFactId] : []), ...bulletIds],
      subroles,
    };
  });

  const sideProjects = list("projects").map((entry, i) => {
    const id = `p${i}`;
    const where = at(`projects[${i}]`);
    const project = asObject(entry, where);
    return {
      id,
      name: asText(project.get("name"), `${where}.name`),
      linkLabel: optional(project.get("linkLabel"), (v) => asText(v, `${where}.linkLabel`)),
      linkUrl: optional(project.get("linkUrl"), (v) => asText(v, `${where}.linkUrl`)),
      factIds: textList(project.get("bullets"), `${where}.bullets`).map((text, j) =>
        add(`${id}.b${j}`, `side:${id}`, "bullet", text)
      ),
    };
  });

  const skills = asList(root.get("skills"), at("skills")).map((entry, i) => {
    const where = at(`skills[${i}]`);
    const group = asObject(entry, where);
    const category = asText(group.get("category"), `${where}.category`);
    const items = asText(group.get("items"), `${where}.items`);
    return { id: add(`sk${i}`, "global", "skill", `${category}: ${items}`), category, items: splitSkillItems(items) };
  });
  const lines = (key: string, prefix: string, kind: "education" | "certification") =>
    list(key).map((entry, i) => {
      const text = asText(entry, at(`${key}[${i}]`));
      return { id: add(`${prefix}${i}`, "global", kind, text), text };
    });

  const contact = asObject(root.get("contact"), at("contact"));
  const contactText = (key: string) => asText(contact.get(key), at(`contact.${key}`));
  return {
    name: asText(root.get("name"), at("name")),
    contact: {
      location: contactText("location"),
      phone: contactText("phone"),
      email: contactText("email"),
      links: asList(contact.get("links"), at("contact.links")).map((entry, i) => {
        const where = at(`contact.links[${i}]`);
        const link = asObject(entry, where);
        return { label: asText(link.get("label"), `${where}.label`), url: asText(link.get("url"), `${where}.url`) };
      }),
    },
    roles,
    sideProjects,
    skills,
    education: lines("education", "ed", "education"),
    certifications: lines("certifications", "ct", "certification"),
    facts,
  };
}

// ---------------------------------------------------------------------------
// Fact files and guides
// ---------------------------------------------------------------------------

interface DocLine { number: number; text: string; section?: string; avoid: boolean }

// A string literal keeps TypeScript parsers from treating the opener as a JS line comment.
const HTML_COMMENT = new RegExp("<!--[\\s\\S]*?(?:-->|$)", "g");

/** Split a markdown file into fact lines and avoid lines, keeping file line numbers. */
function readDocLines(markdown: string, avoidHeading: RegExp): DocLine[] {
  const visible = markdown.replace(HTML_COMMENT, (comment) => comment.replace(/[^\n]/g, ""));
  const result: DocLine[] = [];
  let trail: { level: number; text: string }[] = [];
  let avoidLevel: number | undefined;

  visible.split(/\r?\n/).forEach((rawLine, i) => {
    const line = rawLine.trim();
    // Blank lines, rules, code fences and table separators carry no facts.
    if (line === "" || /^(?:[-*_]\s*){3,}$/.test(line) || /^(?:```|~~~)/.test(line) || /^\|?[\s:|-]+\|[\s:|-]*$/.test(line)) return;
    const number = i + 1;
    const section = () => trail.map((h) => h.text).join(" > ") || undefined;

    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2];
      if (avoidLevel !== undefined && level <= avoidLevel) avoidLevel = undefined;
      trail = trail.filter((h) => h.level < level);
      const above = section();
      trail.push({ level, text });
      if (avoidLevel !== undefined) return;
      if (avoidHeading.test(normaliseText(text))) avoidLevel = level;
      else result.push({ number, text, section: above, avoid: false });
      return;
    }

    const text = line.replace(/^(?:>\s*)*(?:(?:[-*+•]|\d+[.)])\s+)?/, "").trim();
    if (text === "") return;
    const plain = normaliseText(text).replace(/^\*\*|\*\*:?$/g, "").trim();
    const boldOnly = /^\*\*[^*]+\*\*:?$/.test(line);
    const unmarkedHeading = (boldOnly || line.endsWith(":")) && plain.split(/\s+/).length <= MAX_UNMARKED_HEADING_WORDS;
    // An unmarked avoid heading runs to the next real or bold heading.
    const unmarkedLevel = 7;
    if (unmarkedHeading && avoidLevel === undefined && avoidHeading.test(plain)) {
      avoidLevel = unmarkedLevel;
      return;
    }
    if (boldOnly && avoidLevel === unmarkedLevel) avoidLevel = undefined;
    const avoid = avoidLevel !== undefined || AVOID_LINE.test(plain.replace(/"[^"]*"/g, '""'));
    result.push({ number, text, section: section(), avoid });
  });
  return result;
}

/** A single word and its plain inflections (`guru`, `gurus`; `leverage`, `leveraging`), as literal text. */
function inflectedWordPattern(word: string): string {
  const forms = [`${escapeRegExp(word)}(?:s|es|d|ed|ing|ly)?`];
  if (/e$/i.test(word)) forms.push(`${escapeRegExp(word.slice(0, -1))}(?:ing|ed)`);
  if (/y$/i.test(word)) forms.push(`${escapeRegExp(word.slice(0, -1))}(?:ies|ied|ily)`);
  return `(?<![\\p{L}\\p{N}])(?:${forms.join("|")})(?![\\p{L}\\p{N}])`;
}

/**
 * A client name as whole words with anything between them. A long enough name
 * also matches with its separators moved or removed; in a short one that would
 * hit ordinary words.
 */
function clientNamePattern(name: string): string {
  const minChars = Math.max(1, getEnvNumber("CV_CHECK_MIN_SQUASHED_NAME_CHARS", DEFAULT_MIN_SQUASHED_NAME_CHARS));
  return [...squashedName(name)].length >= minChars ? squashedPattern(name) : skeletonPattern(name);
}

/** A sentence that gives the wording to use. `Use of "x"` and `Say nothing about "x"` do not. */
const RECOMMENDS = /^["'*_\s-]*(?:say|use|write|prefer|call it)\b(?!\s+(?:of|no|nothing|neither|never)\b)/i;
/** Inside such a sentence, the wording it warns against: `Say "x", not "y"`. */
const WARNS_BEFORE_QUOTE = /\b(?:(?:not|don't|never)(?:\s+(?:say|copy|claim|use|mention|write))?|avoid|instead of|rather than|than|over)\s+$/i;
const PREFERS_TO = /^\W*prefer\b.*\bto\s+$/i;
const LISTED_WITH_PREVIOUS = /^[\s,]*(?:or|and|nor)?\s*$/i;
const CALLED_SAFE = /^\s*(?:is|are)\s+(?:(?:always|also)\s+)?(?:safe|fine|ok|okay|correct|accurate|acceptable)\b/i;

/** The double-quoted phrases of an avoid line that it does not recommend. */
function quotesToBan(line: string): string[] {
  const text = normaliseText(line);
  const quotes = [...text.matchAll(/"([^"]*)"/g)].map((match) => ({
    phrase: match[1], start: match.index!, end: match.index! + match[0].length,
  }));
  // A full stop inside a quote does not end the sentence around it, unless it is the quote's last character.
  const masked = text.replace(/"([^"]*)"/g, (_, inner: string) => `"${"x".repeat(Math.max(0, inner.length - 1))}${inner.slice(-1)}"`);
  const sentences = sentenceSpans(masked);
  let warned = false;
  return quotes
    .filter(({ start, end }, i) => {
      const sentence = sentences.findLast((span) => span.start <= start)?.start ?? 0;
      const clause = Math.max(sentence, masked.lastIndexOf(";", start) + 1);
      const previous = quotes[i - 1];
      const listed = previous !== undefined && previous.start >= clause && LISTED_WITH_PREVIOUS.test(text.slice(previous.end, start));
      const lead = text.slice(clause, start);
      warned = (listed && warned) || WARNS_BEFORE_QUOTE.test(lead) || PREFERS_TO.test(lead);
      return !CALLED_SAFE.test(text.slice(end)) && (warned || !RECOMMENDS.test(lead));
    })
    .map(({ phrase }) => phrase);
}

/** A quoted phrase without the spaces and punctuation around it. */
const trimPhrase = (phrase: string) => phrase.replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/g, "");
const phraseKey = (phrase: string) => trimPhrase(normaliseText(phrase)).toLowerCase();

/** Each phrase an avoid line bans becomes a claim rule. `key` is the file's opaque id prefix. */
function claimRules(key: string, line: DocLine, notBanned: ReadonlySet<string>, scope?: FactScope): BannedRule[] {
  return quotesToBan(line.text)
    .map(trimPhrase)
    .filter((phrase) => phrase !== "" && !notBanned.has(phraseKey(phrase)))
    .map((phrase, i) => ({
      id: `avoid.${key}.${line.number}.${i}`,
      kind: "claim",
      pattern: /^\p{L}+$/u.test(phrase) ? inflectedWordPattern(phrase) : skeletonPattern(phrase, true),
      reason: line.text,
      ...(scope === undefined ? {} : { scope }),
    }));
}

/** `e1.b1` covers `e1.b1` but not `e1.b10`; `e1.b` covers every bullet of `e1`. */
function matchesIdPrefix(id: string, prefix: string): boolean {
  return id.startsWith(prefix) && !(/\d$/.test(prefix) && /^\d/.test(id.slice(prefix.length)));
}

export function packFromSources(sources: PackSources): Pack {
  const manifest = parseManifest(sources.manifest);
  const master = buildMaster(sources.master);
  const { facts } = master;
  const avoidHeading = avoidHeadingPattern();

  // One entry per fact file. With two, `supersedes` would apply from both and the scope from the first
  // only, so a scoped file listed unscoped first would have its facts usable under any employer.
  const listedFiles = new Set<string>();
  manifest.docs.forEach((doc, i) => {
    if (listedFiles.has(doc.file)) throw new ServiceError(`pack.json docs[${i}].file is already listed`);
    listedFiles.add(doc.file);
  });

  // Hide replaced master facts before doc facts exist, so a prefix can only match the master.
  manifest.docs.forEach((doc, i) => {
    for (const prefix of doc.supersedes) {
      const hidden = Object.keys(facts).filter((id) => matchesIdPrefix(id, prefix));
      if (hidden.length === 0) throw new ServiceError(`pack.json docs[${i}].supersedes has a prefix that matches no fact`);
      for (const id of hidden) delete facts[id];
    }
  });
  // A hidden fact must not stay printable or checkable through the lists built from the same entry.
  const isKept = (id: string) => Object.hasOwn(facts, id);
  const kept = (ids: string[]) => ids.filter(isKept);
  const roles = master.roles.map((role) => ({
    ...role,
    blurbFactId: role.blurbFactId && isKept(role.blurbFactId) ? role.blurbFactId : undefined,
    factIds: kept(role.factIds),
    subroles: role.subroles
      .filter((sub) => isKept(`${sub.id}.h`))
      .map((sub) => ({ ...sub, factIds: kept(sub.factIds) })),
  }));
  const sideProjects = master.sideProjects.map((project) => ({ ...project, factIds: kept(project.factIds) }));

  const scopes = new Set<FactScope>([
    "global",
    ...roles.flatMap((role) => [`role:${role.id}`, ...role.subroles.map((sub) => `project:${sub.id}`)]),
    ...sideProjects.map((project) => `side:${project.id}`),
  ]);

  const avoid: string[] = [];
  const banned: BannedRule[] = [
    ...manifest.clientNames.map((name, i): BannedRule => ({
      id: `client.${i}`, kind: "client", pattern: clientNamePattern(name), reason: "Client names stay private. Describe the client instead.",
    })),
    ...manifest.bannedClaims.map((claim, i): BannedRule => ({ id: `claim.${i}`, kind: "claim", ...claim })),
  ];
  const notBanned = new Set(manifest.notBanned.map(phraseKey));
  const collectAvoid = (key: string, line: DocLine, ruleScope?: FactScope) => {
    avoid.push(line.text);
    banned.push(...claimRules(key, line, notBanned, ruleScope));
  };

  const slugs = new Set<string>();
  manifest.docs.forEach((doc, i) => {
    if (!sources.docs.some((source) => source.file === doc.file)) {
      throw new ServiceError(`pack.json docs[${i}].file was not found in the pack`);
    }
    if (doc.scope !== undefined && !scopes.has(doc.scope)) {
      throw new ServiceError(`pack.json docs[${i}].scope does not match a role or project`);
    }
    if (doc.slug === undefined) return;
    if (!/^[a-z0-9-]+$/i.test(doc.slug)) {
      throw new ServiceError(`pack.json docs[${i}].slug may hold only letters, digits and hyphens`);
    }
    if (slugs.has(doc.slug)) throw new ServiceError(`pack.json docs[${i}].slug is already used by another fact file`);
    slugs.add(doc.slug);
  });
  const ordered = [...sources.docs].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  ordered.forEach((source, position) => {
    const entry = manifest.docs.find((doc) => doc.file === source.file);
    // Never derived from the file name: that can name a client.
    const key = entry?.slug === undefined ? `d${position + 1}` : `d.${entry.slug}`;
    const scope = entry?.scope ?? "global";
    for (const line of readDocLines(source.text, avoidHeading)) {
      if (line.avoid) {
        collectAvoid(key, line, scope === "global" ? undefined : scope);
        continue;
      }
      const id = `${key}.${line.number}`;
      facts[id] = { id, scope, text: line.text, kind: "doc", ...(line.section ? { section: line.section } : {}) };
    }
  });
  for (const [name, text] of Object.entries(sources.guides)) {
    for (const line of readDocLines(text, avoidHeading)) if (line.avoid) collectAvoid(`guide-${name}`, line);
  }

  // The code check matches a listed name only. These lines tell the models the name is private, so a
  // shortened form they were never told about can still be caught by the reviewer or the verifier.
  const privateNames = manifest.clientNames.map((name) => `"${name}" is a private client name. Describe the client instead.`);
  avoid.push(...privateNames);

  const { referenceExample } = manifest;
  if (referenceExample !== undefined && !sources.examples.some((example) => example.name === referenceExample)) {
    throw new ServiceError("pack.json referenceExample does not match an example folder");
  }
  return {
    ...master,
    roles,
    sideProjects,
    skills: master.skills.filter((group) => isKept(group.id)),
    education: master.education.filter((entry) => isKept(entry.id)),
    certifications: master.certifications.filter((entry) => isKept(entry.id)),
    guides: { ...sources.guides, avoid, privateNames },
    banned,
    examples: sources.examples,
    ...(referenceExample === undefined ? {} : { referenceExample }),
  };
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function readIfPresent(path: string, label: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(path);
  } catch (cause) {
    if (isNotFound(cause)) return undefined;
    throw new ServiceError(`CV pack: ${label} could not be read`);
  }
}

async function readRequired(path: string, label: string): Promise<string> {
  const content = await readIfPresent(path, label);
  if (content === undefined) throw new ServiceError(`CV pack: ${label} is missing`);
  return content.toString("utf8");
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ServiceError(`CV pack: ${label} is not valid JSON`);
  }
}

/** List a pack folder. The OS error holds the private path, so it is dropped, not attached. */
async function listFolder(dir: string, label: string, missingIsEmpty: boolean): Promise<Dirent[]> {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (cause) {
    if (missingIsEmpty && isNotFound(cause)) return [];
    throw new ServiceError(`CV pack: ${label} could not be read`);
  }
}

async function loadExamples(dir: string, options: LoadPackOptions): Promise<PackExample[]> {
  const entries = await listFolder(dir, "the examples folder", true);
  const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const examples: PackExample[] = [];
  for (const [i, name] of names.entries()) {
    const label = `examples folder ${i + 1}`;
    const cv = await readIfPresent(join(dir, name, "cv.docx"), label);
    if (!cv) continue;
    const letter = await readIfPresent(join(dir, name, "letter.docx"), label);
    const jd = await readIfPresent(join(dir, name, "jd.md"), label);
    try {
      examples.push({
        name,
        cvText: await options.extractDocxText(cv),
        ...(letter ? { letterText: await options.extractDocxText(letter) } : {}),
        ...(jd ? { jdText: jd.toString("utf8") } : {}),
      });
    } catch {
      throw new ServiceError(`CV pack: ${label} has a document that could not be read`);
    }
  }
  return examples;
}

/**
 * Read a pack folder. Throws `ServiceError` with a message that is safe to log.
 * A guide is not a fact file unless the manifest also lists it under `docs`.
 */
export async function loadPack(dir: string, options: LoadPackOptions): Promise<Pack> {
  const master = parseJson(await readRequired(join(dir, "master_cv.json"), "master_cv.json"), "master_cv.json");
  const manifestFile = await readIfPresent(join(dir, "pack.json"), "pack.json");
  const manifestJson = manifestFile && parseJson(manifestFile.toString("utf8"), "pack.json");
  const manifest = parseManifest(manifestJson);

  const guides = {
    voice: await readRequired(join(dir, manifest.guides.voice), "the voice guide"),
    story: await readRequired(join(dir, manifest.guides.story), "the story guide"),
  };
  const guideFiles = Object.values(manifest.guides);
  const listed = new Set(manifest.docs.map((doc) => doc.file));
  const files = (await listFolder(dir, "the pack folder", false))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((file) => file.endsWith(".md") && (listed.has(file) || !guideFiles.includes(file)))
    .sort();
  const docs = await Promise.all(
    files.map(async (file, i) => ({ file, text: await readRequired(join(dir, file), `fact file ${i + 1}`) }))
  );
  const examples = await loadExamples(join(dir, "examples"), options);
  return packFromSources({ master, docs, guides, examples, manifest: manifestJson });
}

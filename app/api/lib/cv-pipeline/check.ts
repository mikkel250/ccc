/**
 * Code check of a draft against its cited facts (plan section "Rules the code
 * check enforces"). Pure: no I/O, no logging, no model.
 *
 * The contract: a tracing check over a closed character set. It answers three
 * questions and no others.
 * 1. Does every number, year, employer, title, tool and link in a printable
 *    string occur in a source that place may use?
 * 2. Is every hedge and status the source attaches to a number still attached
 *    in the line?
 * 3. Does any banned rule match?
 *
 * It does not judge meaning: which of two nouns a number counts when the
 * wording is free, whether a verb is stronger than the fact, whether a
 * paraphrase amounts to an absolute. The pipeline's `verify` model step judges
 * that line by line. The rules that tie a number to what it counts (counted
 * noun, team size, a shared word for a percentage or multiple) and the reach of
 * a hedge are best effort: extra protection, not a guarantee.
 *
 * Characters: a printable string holds only tab, printable ASCII, Latin letters
 * and `config/cv/characters.json`. Anything else is an error naming the code
 * point. Sources are compared in their plain form (`normaliseText`); a cited
 * fact that still has another character then is an error at the citing line.
 *
 * `Issue.where` is safe to log, so ids that do not resolve appear by position
 * (`cv.roles.2`), never as the text the model wrote. Positions are 0-based.
 *
 * Where support may come from:
 * - A CV line (summary, blurb, bullet, heading, technology line) is supported
 *   only by the facts it cites. The job description, the research and the plan
 *   are never evidence for a CV line.
 * - A skills-list fact vouches for a tool in the skills section, the summary,
 *   the letter and the reply. Under a role, project or side project it vouches
 *   for nothing: a cited fact from that entry has to name the tool.
 * - Letter and reply are read sentence by sentence. A sentence may also
 *   restate the job description and the research only when it addresses the
 *   company ("you", "your") or names it in full (the request's company, or the
 *   plan's when the job description has that name), and has no first person,
 *   singular or plural. Every other sentence, a subjectless one included, is a
 *   statement about the candidate and is supported only by the cited facts.
 * - The company and role named in the request need no source in the letter and
 *   reply (the role in the headline too), but only where the full name stands:
 *   the role "Terraform Engineer" does not free "Terraform". `plan.company` and
 *   `plan.jobTitle` are model-written, so they count only when the job
 *   description has them.
 * - Text that cites nothing (headline, skill category and items, greeting,
 *   closing) states no number and no absolute, unless all of it is the value
 *   the pack or the request has for that field.
 *
 * Banned rules, characters, fact ids and placeholders are checked over
 * `printableStrings`: every string that can reach a document, whether the model
 * wrote it or the assembler copies it from the pack. A rule with a `scope`
 * applies only to lines citing a fact of that scope.
 */
import { copiedFields, printedDraft } from "./assemble";
import type { CheckConfig } from "./check-config";
import { unprintableReasons, type UnprintableReason } from "./printable";
import {
  buildSupport,
  compilePattern,
  countsSameNoun,
  disallowedCharacters,
  escapeRegExp,
  extractJobTerms,
  extractNumbers,
  extractTerms,
  hedgeClassesFor,
  isTimeQuantity,
  normaliseText,
  numbersMatch,
  phrasePattern,
  sentenceSpans,
  sharesContentWord,
  skeletonPattern,
  type HedgeClass,
  type NumberSignal,
  type NumberUnit,
  type Term,
  type TermOptions,
  type TermSupport,
} from "./text-signals";
import type {
  BannedRuleKind,
  Draft,
  DraftLine,
  DraftRole,
  DraftSkillGroup,
  Fact,
  FactScope,
  Issue,
  IssueCode,
  IssueSeverity,
  Pack,
  Plan,
  RoleKind,
} from "./types";

export interface CheckContext {
  jobDescription: string;
  research?: string;
  config: CheckConfig;
  roleKind?: RoleKind;
  /** Company named in the request. The letter and reply may name it without a fact. */
  company?: string;
  /** Role title named in the request. The letter, reply and headline may use it without a fact. */
  role?: string;
}

export interface PrintableString {
  /** Location path, safe to log. */
  where: string;
  text: string;
  /** `draft`: written by the model. `pack`: copied from the pack by id when the documents are assembled. */
  source: "draft" | "pack";
}

/** A printable string with the facts it cites; strings that cannot cite have none. */
interface CitedString extends PrintableString { factIds?: string[] }

/** Where a line stands and what it may lean on. */
interface Place {
  where: string;
  /** Scopes the line may cite; undefined means any planned fact. */
  scopes?: FactScope[];
  /** Names the line may use without a fact: its own employer or project. */
  ownNames: string[];
  /** Names of the request the line may use where they stand in full: `Terraform Engineer` does not free `Terraform`. */
  requestNames: string[];
  /** Letter and reply: a sentence that is not about the candidate may restate the job description and research. */
  prose: boolean;
  /** Summary, letter and reply: a cited skills-list fact vouches for a tool. Under a role or project it does not. */
  skillFactsCount: boolean;
  /** Bullets, blurbs and headings avoid the first person. */
  impersonal: boolean;
  /** Headings and technology lines: the first word can be a name too. */
  checkFirstWord: boolean;
  /** Letter paragraphs that claim nothing may cite nothing. */
  mayCiteNothing: boolean;
}

interface PlacedLine { place: Place; line: DraftLine }
interface Span { start: number; end: number }
/** True when the position is in a sentence that may restate the job description and research. */
type OutsideAllowed = (position: number) => boolean;

interface FactSignals {
  text: string;
  numbers: NumberSignal[];
  hedges: Set<string>[];
  absolutes: Set<string>;
}

const BANNED_CODES: Record<BannedRuleKind, IssueCode> = {
  phrase: "banned_phrase",
  claim: "banned_claim",
  client: "client_name",
};
const FIRST_PERSON_I =
  /(?<![\p{L}\p{N}/])(?<!\b(?:[Pp]hase|[Tt]ype|[Tt]ier|[Ll]evel|[Pp]art|[Cc]lass|[Ss]eries|[Ss]tage)\s)I(?![\p{L}\p{N}/])/u;
const FIRST_PERSON_OTHER = /(?<![\p{L}\p{N}])(?:my|me|mine|myself)(?![\p{L}\p{N}])/iu;
/** Marks a letter or reply sentence as a statement about the candidate. Wider than the bullet rule on purpose. */
const CANDIDATE_SENTENCE =
  /(?<![\p{L}\p{N}/.])(?:i(?:'(?:m|ve|d|ll))?|me|my|mine|myself|we(?:'(?:re|ve|d|ll))?|our|ours|ourselves)(?![\p{L}\p{N}/]|\.\p{L})/iu;
/** Apart from the others because `US` is a country. */
const CANDIDATE_SENTENCE_US = /(?<![\p{L}\p{N}/.])[Uu]s(?![\p{L}\p{N}/]|\.\p{L})/u;
/** Marks a letter or reply sentence as addressed to the company. "We" does not: in a letter it is the candidate's team. */
const COMPANY_SENTENCE = /(?<![\p{L}\p{N}])(?:you|your|yours|yourselves)(?![\p{L}\p{N}])/iu;
const CANDIDATE_SENTENCE_HINT =
  " A sentence about the candidate may use only the cited facts. If this is the company's detail, give it a sentence of its own that says \"you\" or \"your\" or names the company, and has no \"I\", \"my\", \"we\" or \"our\".";
/** Characters before a number searched for a word such as "over" or "exactly". */
const WORD_LOOK_BACK_CHARS = 20;
const MAX_SUGGESTED_FACTS = 3;

/** Folding would join these to the number: `85²` would read as 852. */
const DIGIT_WITH_SUPERSCRIPT = /\p{N}[\u00B2\u00B3\u00B9\u2070-\u209F]/gu;

/** Units that say how much of something, or how many times more. */
const SHARE_UNITS: ReadonlySet<NumberUnit> = new Set<NumberUnit>(["percent", "points", "fraction", "times"]);

const NEVER_OUTSIDE: OutsideAllowed = () => false;

/** The skills list proves the skill, not that it was used in a given job. */
function isSkillListFact(fact: Fact): boolean {
  return fact.kind === "skill" && fact.scope === "global";
}

// Location labels. An id the pack has is used as it is; any other id is text the model wrote, so
// its place is given by position. Every label shown to a model or reported in an issue comes from here.
export function roleWhere(pack: Pack, roleId: string, position: number): string {
  return pack.roles.some((role) => role.id === roleId) ? `cv.${roleId}` : `cv.roles.${position}`;
}
export function projectWhere(pack: Pack, roleId: string, subroleId: string, parent: string, position: number): string {
  const known = pack.roles.find((role) => role.id === roleId)?.subroles.some((sub) => sub.id === subroleId);
  return known ? `cv.${subroleId}` : `${parent}.projects.${position}`;
}
export function sideProjectWhere(pack: Pack, projectId: string, position: number): string {
  return pack.sideProjects.some((project) => project.id === projectId) ? `cv.${projectId}` : `cv.projects.${position}`;
}

interface PrintLayout { plan: Plan; roleKind: RoleKind }

/** Check all written lines. Without a layout, conservatively include selected source metadata too. */
export function printableStrings(draft: Draft, pack: Pack, layout?: PrintLayout): PrintableString[] {
  return citedStrings(draft, pack, layout);
}

function citedStrings(draft: Draft, pack: Pack, layout?: PrintLayout): CitedString[] {
  const fields = layout ? copiedFields(pack, layout.plan, layout.roleKind) : pack;
  const found: CitedString[] = [];
  const add = (source: PrintableString["source"], where: string, text: string | undefined) => {
    if (text !== undefined) found.push({ where, text, source });
  };
  const addLine = (where: string, line: DraftLine | undefined) => {
    if (line) found.push({ where, text: line.text, source: "draft", factIds: line.factIds });
  };
  const bullets = (where: string, lines: DraftLine[]) => lines.forEach((line, i) => addLine(`${where}.b${i}`, line));
  const { cv, letter, reply } = draft;

  add("pack", "cv.name", fields.name);
  add("pack", "cv.contact.location", fields.contact.location);
  add("pack", "cv.contact.phone", fields.contact.phone);
  add("pack", "cv.contact.email", fields.contact.email);
  fields.contact.links.forEach((link, i) => {
    add("pack", `cv.contact.links.${i}`, link.label);
    add("pack", `cv.contact.links.${i}`, link.url);
  });
  add("draft", "cv.headline", cv.headline);
  addLine("cv.summary", cv.summary);

  cv.roles.forEach((role, position) => {
    const source = fields.roles.find((r) => r.id === role.roleId);
    const where = roleWhere(pack, role.roleId, position);
    add("pack", `${where}.title`, source?.title);
    if (!layout) add("pack", `${where}.location`, source?.location);
    add("pack", `${where}.years`, source?.years);
    addLine(`${where}.blurb`, role.blurb);
    bullets(where, role.bullets ?? []);
    (role.projects ?? []).forEach((project, i) => {
      const at = projectWhere(pack, role.roleId, project.subroleId, where, i);
      if (!layout) add("pack", `${at}.title`, source?.subroles.find((sub) => sub.id === project.subroleId)?.heading);
      addLine(`${at}.heading`, project.heading);
      addLine(`${at}.tech`, project.tech);
      bullets(at, project.bullets);
    });
  });
  cv.sideProjects.forEach((project, i) => {
    const source = fields.sideProjects.find((p) => p.id === project.projectId);
    const where = sideProjectWhere(pack, project.projectId, i);
    add("pack", `${where}.name`, source?.name);
    add("pack", `${where}.link`, source?.linkLabel);
    add("pack", `${where}.link`, source?.linkUrl);
    bullets(where, project.bullets);
  });
  cv.skills.forEach((group, i) => {
    add("draft", `cv.skills.${i}`, group.category);
    for (const item of group.items) add("draft", `cv.skills.${i}`, item);
  });
  cv.educationIds.forEach((id, i) => add("pack", `cv.education.${i}`, fields.education.find((entry) => entry.id === id)?.text));
  cv.certificationIds.forEach((id, i) =>
    add("pack", `cv.certifications.${i}`, fields.certifications.find((entry) => entry.id === id)?.text)
  );

  if (letter) {
    add("draft", "letter.greeting", letter.greeting);
    letter.paragraphs.forEach((line, i) => addLine(`letter.p${i}`, line));
    add("draft", "letter.closing", letter.closing);
  }
  addLine("reply", reply);
  return found;
}

/** What is wrong with a text the builders would refuse, for the message to the reviser. */
const UNPRINTABLE: Record<UnprintableReason, string> = {
  start: "starts with a list mark, a dash or another character a line may not start with",
  numbered: "starts like a numbered list item",
  edge: "has a space at its start or end",
  markup: "holds Markdown or HTML markup (an asterisk, a backtick, an underscore that is not inside a word, or a tag)",
  bracket: "holds a bracket or a brace",
};

const skillParts = (item: string): string[] => item.split(/[(),/]|\s+(?:and|&)\s+/).map((part) => part.trim()).filter(Boolean);

/** The master skills list with the parts of each entry, and whether a draft skill is one of them. */
function skillLookup(pack: Pack, supportFrom: (texts: string[]) => TermSupport): { packSkills: string[]; isListed: (text: string) => boolean } {
  const packSkills = pack.skills.flatMap((group) => group.items.flatMap((item) => [item, ...skillParts(item)]));
  const isListed = (text: string) => packSkills.some((known) => supportFrom([known]).hasPhrase(text) && supportFrom([text]).hasPhrase(known));
  return { packSkills, isListed };
}

export interface SkillEvidence {
  /** The skill group's location, `cv.skills.N`. */
  where: string;
  /** The skills of the group that are not on the master skills list. */
  skills: string[];
  /** The planned facts that mention one of them. Empty when none does. */
  factIds: string[];
}

/**
 * The skills of a draft that are not on the master skills list, by group,
 * with the planned facts that mention them. The code check lets such a skill
 * through when a planned fact has its words, which a fact denying the skill
 * ("has not used X") also does. The verify step is given these facts and
 * judges whether they show the candidate used or knows the skill.
 * Groups whose skills are all listed are left out.
 */
export function skillsFromFacts(draft: Draft, plan: Plan, pack: Pack, config: CheckConfig): SkillEvidence[] {
  const cache = new Map<string, TermSupport>();
  const supportFrom = (texts: string[]): TermSupport => {
    const key = texts.join("\u0000");
    const support = cache.get(key) ?? buildSupport(texts, config.terms);
    cache.set(key, support);
    return support;
  };
  const planned = new Set(plan.factIds);
  const facts = Object.values(pack.facts).filter(
    (fact) => planned.has(fact.id) && fact.kind !== "skill" && fact.text.length <= config.limits.maxTextChars
  );
  const { isListed } = skillLookup(pack, supportFrom);
  return draft.cv.skills.flatMap((group, i) => {
    const skills = group.items.flatMap((item) => {
      const parts = skillParts(item);
      if (isListed(item) || (parts.length > 1 && parts.every(isListed))) return [];
      return parts.length > 1 ? parts.filter((part) => !isListed(part)) : [item];
    });
    if (skills.length === 0) return [];
    const factIds = skills.flatMap((skill) => facts.filter((fact) => supportFrom([fact.text]).hasPhrase(skill)).map((fact) => fact.id));
    return [{ where: `cv.skills.${i}`, skills, factIds: [...new Set(factIds)] }];
  });
}

/** The absolute claims a text makes. Rules sharing an id are one absolute; a `noun` group makes the noun part of the claim. */
function absoluteClaimsIn(text: string, rules: { id: string; pattern: RegExp }[]): { key: string; quote: string; start: number; end: number }[] {
  return rules.flatMap(({ id, pattern }) =>
    [...text.matchAll(pattern)].map((match) => ({
      key: `${id}:${(match.groups?.noun ?? "").toLowerCase().replace(/s$/, "")}`,
      quote: match[0],
      start: match.index!,
      end: match.index! + match[0].length,
    }))
  );
}

/**
 * True when `shortened` still says everything `original` said that this check
 * can read: every number with its unit, period and hedges (a number stated
 * twice is two numbers), every status (proof of concept, pilot) and every
 * absolute (never, no downtime, every customer). The signals are the ones
 * `checkDraft` traces to facts, from the same config. For a line that is
 * reworded only to be shorter: `checkDraft` looks at the numbers a line still
 * has, and the verifier allows a detail to be left out, so neither would
 * notice one that went missing. A text longer than the check reads is refused.
 *
 * It cannot see a plain "not": only the absolutes in the config are read.
 */
export function keepsNumbersAndQualifiers(original: string, shortened: string, config: CheckConfig): boolean {
  if (original.length > config.limits.maxTextChars || shortened.length > config.limits.maxTextChars) return false;
  const before = normaliseText(original);
  const after = normaliseText(shortened);
  const { hedges } = config.qualifiers;

  const numbers = extractNumbers(before);
  const kept = extractNumbers(after);
  const unused = new Set(kept.keys());
  for (const [index, number] of numbers.entries()) {
    const needed = [...hedgeClassesFor(before, numbers, index, hedges)];
    const same = [...unused].find((candidate) => {
      if (!numbersMatch(number, kept[candidate])) return false;
      const has = hedgeClassesFor(after, kept, candidate, hedges);
      return needed.every((id) => has.has(id));
    });
    if (same === undefined) return false;
    unused.delete(same);
  }

  for (const status of config.qualifiers.status) {
    const pattern = compilePattern(status.terms.map(phrasePattern).join("|"));
    if (pattern.test(before) && !pattern.test(after)) return false;
  }

  const absolutes = config.absolutes.map((rule) => ({ id: rule.id, pattern: compilePattern(rule.pattern, "g") }));
  const stillClaimed = new Set(absoluteClaimsIn(after, absolutes).map((claim) => claim.key));
  return absoluteClaimsIn(before, absolutes).every((claim) => stillClaimed.has(claim.key));
}

export function checkDraft(draft: Draft, plan: Plan, pack: Pack, ctx: CheckContext): Issue[] {
  const { config } = ctx;
  const { limits } = config;
  const issues: Issue[] = [];
  /** One key per (code, where, message): a draft can raise thousands of issues, and a repeat is found without reading the earlier ones. */
  const reported = new Set<string>();
  const report = (code: IssueCode, where: string, message: string, severity: IssueSeverity = "error") => {
    const key = JSON.stringify([code, where, message]);
    if (reported.has(key)) return;
    reported.add(key);
    issues.push({ code, severity, where, message });
  };

  // --- Limits: a text too long for the configured patterns is reported, never cut short ---

  function fits(where: string, text: string): boolean {
    if (text.length <= limits.maxTextChars) return true;
    report(
      "structure",
      where,
      `This text is longer than the check reads (${limits.maxTextChars} characters, CV_CHECK_MAX_TEXT_CHARS), so none of it was checked. Shorten or split it.`
    );
    return false;
  }
  function sourceText(where: string, text: string): string {
    if (text.length <= limits.maxSourceChars) return text;
    report(
      "structure",
      where,
      `This text is longer than the check reads (${limits.maxSourceChars} characters, CV_CHECK_MAX_SOURCE_CHARS), so nothing was taken from it.`
    );
    return "";
  }
  const isReadable = (text: string) => text.length <= limits.maxTextChars;
  const extraCharacters = new Set(config.characters);

  const jobText = sourceText("input.jobDescription", ctx.jobDescription);
  const outsideTexts = [jobText, sourceText("input.research", ctx.research ?? "")];
  const outsideNumbers = outsideTexts.flatMap(extractNumbers);

  const planned = new Set(plan.factIds);
  /** A fact too long to read supports nothing; citing one is reported where it is cited. */
  const allFacts = Object.values(pack.facts).filter((fact) => isReadable(fact.text));
  const plannedFacts = allFacts.filter((fact) => planned.has(fact.id));
  const jobTerms = extractJobTerms(jobText, config.terms);
  const packNames = extractJobTerms(allFacts.map((fact) => fact.text).join("\n"), config.terms);
  const statusTerms = config.qualifiers.status.flatMap((status) => status.terms);
  const abbreviations = [...(config.qualifiers.hedges.abbreviations ?? []), ...(config.terms.abbreviations ?? [])];

  const preciseWords = config.qualifiers.hedges.precise ?? [];
  const precisePattern =
    preciseWords.length === 0 ? undefined : compilePattern(`(?:${preciseWords.map(phrasePattern).join("|")})\\s*$`);
  const hedgeWords = new Set(
    config.qualifiers.hedges.classes
      .flatMap((c) => [...c.before, ...(c.wide ?? []), ...c.after])
      .concat(preciseWords)
      .flatMap((phrase) => phrase.toLowerCase().split(/[^\p{L}]+/u))
  );

  const banned = [...config.bannedPhrases, ...pack.banned].map((rule) => ({ rule, pattern: compilePattern(rule.pattern) }));
  const absolutes = config.absolutes.map((rule) => ({ id: rule.id, pattern: compilePattern(rule.pattern, "g") }));
  const topics = config.conditionalTopics
    .filter((topic) => {
      const jobAsks = compilePattern(topic.jobPattern).test(normaliseText(jobText));
      return !(jobAsks && (topic.planFlag === undefined || plan[topic.planFlag]));
    })
    .map((topic) => ({ topic, pattern: compilePattern(topic.mention) }));
  const statuses = config.qualifiers.status.map((status) => ({
    status,
    pattern: compilePattern(status.terms.map(phrasePattern).join("|")),
  }));

  // --- Reading facts ---------------------------------------------------------

  /** Characters of a fact that are still outside the closed set in its compared form. Line breaks are only layout there. */
  function unreadableCharacters(fact: Fact): string[] {
    const superscripts = [...fact.text.matchAll(DIGIT_WITH_SUPERSCRIPT)].map((match) => match[0].slice(-1)).join("");
    return disallowedCharacters(superscripts + normaliseText(fact.text).replace(/[\r\n]+/g, " "), extraCharacters);
  }

  const absoluteClaims = (text: string) => absoluteClaimsIn(text, absolutes);

  const signalCache = new Map<string, FactSignals>();
  function signalsOf(fact: Fact): FactSignals {
    const cached = signalCache.get(fact.id);
    if (cached) return cached;
    const text = normaliseText(fact.text);
    const numbers = extractNumbers(text);
    const signals: FactSignals = {
      text,
      numbers,
      hedges: numbers.map((_, i) => hedgeClassesFor(text, numbers, i, config.qualifiers.hedges)),
      absolutes: new Set(absoluteClaims(text).map((claim) => claim.key)),
    };
    signalCache.set(fact.id, signals);
    return signals;
  }

  const supportCache = new Map<string, TermSupport>();
  function supportFrom(texts: string[]): TermSupport {
    const key = texts.join("\u0000");
    const support = supportCache.get(key) ?? buildSupport(texts, config.terms);
    supportCache.set(key, support);
    return support;
  }

  /** The company and role being applied for. A name only the plan gives is model-written, so the job text must have it. */
  const jobSupport = supportFrom([jobText]);
  const inJob = (name: string) => name.trim() !== "" && jobSupport.hasPhrase(name);
  const plannedJobTitle = inJob(plan.jobTitle) ? [plan.jobTitle] : [];
  const usableNames = (names: (string | undefined)[]) =>
    names.map((name) => normaliseText(name ?? "").trim()).filter((name) => name !== "" && isReadable(name));
  /** A letter sentence naming one of these is about the company. */
  const companyNames = usableNames([ctx.company, ...(inJob(plan.company) ? [plan.company] : [])]);
  const roleNames = usableNames([ctx.role, ...plannedJobTitle]);

  /** Where a whole name stands in a normalised text, as words, in any case. */
  function nameSpans(text: string, names: string[]): Span[] {
    return names.flatMap((name) =>
      [...text.matchAll(compilePattern(`${skeletonPattern(name, true)}(?![+#])`, "g"))]
        // Separators may vary, but an unsigned C must not absorb C++ or C#.
        .filter((match) => match[0].replace(/[^+#]/g, "") === name.replace(/[^+#]/g, ""))
        .map((match) => ({ start: match.index!, end: match.index! + match[0].length }))
    );
  }
  /** The text with those names written as ordinary letters, so nothing in them is read as a term. Keeps every position. */
  function withoutNames(text: string, names: string[]): string {
    return nameSpans(text, names).reduce(
      (rest, { start, end }) => rest.slice(0, start) + "x".repeat(end - start) + rest.slice(end), text
    );
  }
  /**
   * `target` is not the company Target and `It` is not the company IT: the name
   * has to start with a capital, and a one-word name in capitals has to be in capitals.
   */
  function namesCompany(sentence: string): boolean {
    return companyNames.some((name) =>
      nameSpans(sentence, [name]).some(({ start, end }) => {
        const found = sentence.slice(start, end);
        const inCapitals = /^\p{Lu}+$/u.test(name);
        return found === name || (/^[\p{Lu}\p{N}]/u.test(found) && (!inCapitals || found === found.toUpperCase()));
      })
    );
  }

  /** The employer or project a fact belongs to: citing the fact entitles a letter to name it. */
  function namesBehind(facts: Fact[]): string[] {
    return facts.flatMap((fact) => [
      ...pack.roles
        .filter((role) => fact.scope === `role:${role.id}` || role.subroles.some((sub) => fact.scope === `project:${sub.id}`))
        .map((role) => role.title),
      ...pack.sideProjects.filter((project) => fact.scope === `side:${project.id}`).map((project) => project.name),
    ]);
  }

  /** Tell the reviser where else the missing number or term is, and whether this line may use it. */
  function elsewhere(place: Place, cited: Fact[], has: (fact: Fact) => boolean): string {
    const others = allFacts.filter((fact) => !cited.includes(fact) && has(fact));
    const listed = others.filter(isSkillListFact);
    const worded = others.filter((fact) => !isSkillListFact(fact));
    const ids = (facts: Fact[]) => facts.slice(0, MAX_SUGGESTED_FACTS).map((fact) => fact.id).join(", ");
    const usable = worded.filter((fact) => planned.has(fact.id) && (!place.scopes || place.scopes.includes(fact.scope)));
    if (usable.length > 0) return ` It is in ${ids(usable)}: cite that fact if the line is about it, otherwise remove it.`;
    // A skills list proves the skill, not that it was used in this job, so it is never suggested as proof of use.
    const skillNote = listed.length > 0 ? " The skills list has it too, but that does not show it was used here." : "";
    if (worded.length > 0) return ` It is only in ${ids(worded)}, which this line may not cite.${skillNote} Remove it.`;
    if (listed.length > 0) return " The skills list has it, but nothing shows it was used here. Remove it.";
    return " No fact has it. Remove it.";
  }

  // --- Rules for one text ----------------------------------------------------

  /** Sentences of a letter or reply that are about the company: they address or name it and have no "I", "my" or "we". */
  function outsideAllowedIn(place: Place, text: string): OutsideAllowed {
    if (!place.prose) return NEVER_OUTSIDE;
    const aboutCandidate = (sentence: string) => CANDIDATE_SENTENCE.test(sentence) || CANDIDATE_SENTENCE_US.test(sentence);
    const aboutCompany = (sentence: string) => COMPANY_SENTENCE.test(sentence) || namesCompany(sentence);
    const spans: Span[] = sentenceSpans(text, abbreviations).filter(({ start, end }) => {
      const sentence = text.slice(start, end);
      return !aboutCandidate(sentence) && aboutCompany(sentence);
    });
    return (position) => spans.some((span) => position >= span.start && position < span.end);
  }

  /** Reports the absolutes no fact states. Returns the spans whose numbers need no further check. */
  function checkAbsolutes(where: string, text: string, facts: Fact[]): Span[] {
    const claims = absoluteClaims(text);
    const unsupported = claims.filter((claim) => !facts.some((fact) => signalsOf(fact).absolutes.has(claim.key)));
    for (const claim of unsupported) {
      report("absolute_unsupported", where, `"${claim.quote}" is an absolute that no cited fact states. Say only what the fact says.`);
    }
    // `zero errors` from a fact's `no errors` is settled here too; its zero is not looked up as a number.
    return claims.filter((claim) => unsupported.includes(claim) || /^(?:zero|0)\b/i.test(claim.quote));
  }

  /** The number as written, with its period: `$120K a month`. */
  const withPeriod = (text: string, number: NumberSignal) => {
    if (number.periodEnd !== undefined) return text.slice(number.start, number.periodEnd);
    return number.period === undefined ? number.raw : `${number.raw} per ${number.period}`;
  };
  const isInside = (number: NumberSignal, spans: Span[]) =>
    spans.some((span) => number.start >= span.start && number.end <= span.end);

  /**
   * A number that is part of a name where the whole name stands: the `54` of
   * `Depot 54`. The name must hold a letter: `365` or `24/7` is only a number,
   * so as a name it would excuse any count of that size. And `Nine` does not
   * excuse `nine` or `Nine million`.
   */
  function numberInName(text: string, number: NumberSignal, names: Span[]): boolean {
    return names.some(({ start, end }) => {
      const name = text.slice(start, end);
      return (
        number.start >= start && (number.periodEnd ?? number.unitEnd) <= end &&
        /\p{L}/u.test(name) && /[\p{Lu}\p{N}]/u.test(name)
      );
    });
  }

  function checkNumbers(place: Place, text: string, facts: Fact[], settled: Span[], outsideAllowed: OutsideAllowed): void {
    const numbers = extractNumbers(text);
    // `zero downtime` is already checked as an absolute; a number in the name of the company, of the line's own entry or of a cited fact's entry belongs to the name.
    const names = nameSpans(text, [...place.requestNames, ...place.ownNames, ...namesBehind(facts)]);
    const factsCountOrdinals = facts.some((fact) =>
      signalsOf(fact).numbers.some((n) => n.readings[0].unit === "ordinal" && !n.wordOrdinal)
    );
    numbers.forEach((number, index) => {
      if (number.wordOrdinal && !factsCountOrdinals) return;
      if (isInside(number, settled) || numberInName(text, number, names)) return;
      const has = (fact: Fact) => signalsOf(fact).numbers.some((n) => numbersMatch(number, n));
      const sources = facts.filter(has);
      if (sources.length === 0) {
        const outsideHas = place.prose && outsideNumbers.some((n) => numbersMatch(number, n));
        if (outsideHas && outsideAllowed(number.start)) return;
        const amount = withPeriod(text, number);
        const otherPeriod = facts
          .flatMap((fact) => signalsOf(fact).numbers.map((n) => ({ fact, n })))
          .find(({ n }) => number.period !== undefined && numbersMatch({ ...number, period: undefined }, n));
        const hint = otherPeriod
          ? ` ${otherPeriod.fact.id} has "${withPeriod(signalsOf(otherPeriod.fact).text, otherPeriod.n)}". Keep the fact's period, or leave the period out.`
          : outsideHas ? CANDIDATE_SENTENCE_HINT : elsewhere(place, facts, has);
        report(number.isYear ? "year_untraced" : "number_untraced", place.where, `"${amount}" is not in any cited fact.${hint}`);
        return;
      }
      if (checkCountedNoun(place, number, facts, sources) || checkShare(place, text, number, sources)) return;
      checkHedges(place, text, numbers, index, sources);
    });
  }

  /**
   * Best effort. `Led 85 engineers` and `Led a team of 85` against "three
   * engineers ... 85 clinics": the number is in the fact, but the fact counts
   * something else with it and gives this noun (or the team) another number.
   * `85 sites` passes, since wording is free.
   */
  function checkCountedNoun(place: Place, number: NumberSignal, facts: Fact[], sources: Fact[]): boolean {
    if (number.noun === undefined && !number.sizesGroup) return false;
    const counted = (from: Fact[]) => from.flatMap((fact) => signalsOf(fact).numbers.map((n) => ({ fact, n })));
    const sameThing = (n: NumberSignal) => countsSameNoun(number, n) || (number.sizesGroup && n.sizesGroup);
    const same = counted(sources).filter(({ n }) => numbersMatch(number, n));
    if (same.some(({ n }) => (n.noun === undefined && !n.sizesGroup) || sameThing(n))) return false;
    const other = counted(facts).find(({ n }) => !numbersMatch(number, n) && sameThing(n));
    if (!other) return false;
    const [{ fact, n }] = same;
    const what = (of: NumberSignal) => (of.subject.length > 0 ? of.subject.join(" ") : "the team");
    report(
      "number_untraced",
      place.where,
      `The line has "${number.raw}" for "${what(number)}", but ${fact.id} has that number for "${what(n)}" ` +
        `and ${other.fact.id} has "${other.n.raw}" for "${what(other.n)}". Keep each number with what the fact counts.`
    );
    return true;
  }

  /** Best effort. A percentage or a multiple says nothing alone, so the line needs a word of the sentence that states it. */
  function checkShare(place: Place, text: string, number: NumberSignal, sources: Fact[]): boolean {
    if (!SHARE_UNITS.has(number.readings[0].unit)) return false;
    const sentences = sources.flatMap((fact) => {
      const { text: source, numbers } = signalsOf(fact);
      const spans = sentenceSpans(source, abbreviations);
      return numbers
        .filter((n) => numbersMatch(number, n))
        .map((n) => spans.find((span) => n.start >= span.start && n.start < span.end) ?? { start: 0, end: source.length })
        .map(({ start, end }) => source.slice(start, end));
    });
    if (sentences.some((sentence) => sharesContentWord(text, sentence, hedgeWords))) return false;
    report(
      "number_untraced",
      place.where,
      `${sources[0].id} gives "${number.raw}" for something else: the line shares no word with that sentence. Say what the fact measures.`
    );
    return true;
  }

  function checkHedges(place: Place, text: string, numbers: NumberSignal[], index: number, sources: Fact[]): void {
    const number = numbers[index];
    const lineHedges = hedgeClassesFor(text, numbers, index, config.qualifiers.hedges);
    const hedgedBy = new Map<string, string>();
    for (const fact of sources) {
      const signals = signalsOf(fact);
      signals.numbers.forEach((n, i) => {
        if (numbersMatch(number, n)) for (const id of signals.hedges[i]) hedgedBy.set(id, hedgedBy.get(id) ?? fact.id);
      });
    }
    const classes = config.qualifiers.hedges.classes;
    const before = text.slice(Math.max(0, number.start - WORD_LOOK_BACK_CHARS), number.start);
    const precise = precisePattern?.exec(before)?.[0].trim();
    for (const hedge of classes.filter((c) => hedgedBy.has(c.id) && (precise !== undefined || !lineHedges.has(c.id)))) {
      report(
        "qualifier_dropped",
        place.where,
        `Fact ${hedgedBy.get(hedge.id)} qualifies "${number.raw}" (as in "${hedge.label}"). ${precise === undefined ? "" : `Remove "${precise}". `}Put a qualifier of that kind next to the number.`
      );
    }
    // `more than 40` is a different number from the fact's plain `40`.
    for (const hedge of classes.filter((c) => c.changesValue && lineHedges.has(c.id) && !hedgedBy.has(c.id))) {
      if (isTimeQuantity(number) && isDurationWording(text, number, hedge)) continue;
      report(
        "number_untraced",
        place.where,
        `The line says "${hedge.label}" ${number.raw}, but ${sources[0].id} gives the number without that. Use the number as the fact has it.`
      );
    }
  }

  function isDurationWording(text: string, number: NumberSignal, hedge: HedgeClass): boolean {
    const before = text.slice(Math.max(0, number.start - WORD_LOOK_BACK_CHARS), number.start);
    return (hedge.durationWords ?? []).some((word) => compilePattern(phrasePattern(word)).test(before));
  }

  /** Terms with no source. `outside` vouches only where `outsideAllowed` says the sentence may restate the job. */
  function untracedTerms(
    text: string, own: TermSupport, options: TermOptions, outsideAllowed: OutsideAllowed = NEVER_OUTSIDE, outside?: TermSupport
  ): Term[] {
    const watched = { ...options, watch: jobTerms, watchInitial: packNames };
    return extractTerms(text, config.terms, watched).filter(
      (term) => !own.has(term.key) && !(outside !== undefined && outsideAllowed(term.start) && outside.has(term.key))
    );
  }

  /** Report each run of neighbouring untraced terms once, as one name. */
  function reportUntracedTerms(
    place: Place, text: string, facts: Fact[], own: TermSupport, outsideAllowed: OutsideAllowed, outside?: TermSupport
  ): void {
    const groups: Term[][] = [];
    const scanned = withoutNames(text, place.requestNames);
    for (const term of untracedTerms(scanned, own, { includeInitial: place.checkFirstWord }, outsideAllowed, outside)) {
      const group = groups[groups.length - 1];
      const previous = group?.[group.length - 1];
      if (previous && previous.index === term.index - 1 && /^[\s-]*$/.test(text.slice(previous.end, term.start))) group.push(term);
      else groups.push([term]);
    }
    for (const group of groups) {
      const name = text.slice(group[0].start, group[group.length - 1].end);
      const has = (fact: Fact) => group.every((term) => supportFrom([fact.text]).has(term.key));
      const outsideHas = outside !== undefined && group.every((term) => outside.has(term.key));
      report(
        "term_untraced",
        place.where,
        `"${name}" is not in any cited fact.${outsideHas ? CANDIDATE_SENTENCE_HINT : elsewhere(place, facts, has)}`
      );
    }
  }

  /** What a line may name besides its facts: its own entry and the candidate. `requestNames` are handled where they stand. */
  function ownTexts(place: Place, facts: Fact[]): string[] {
    return [
      ...facts.map((fact) => fact.text),
      ...place.ownNames,
      ...namesBehind(facts),
      pack.name,
      // Calling work a POC or a beta lowers the claim, so it needs no source.
      ...statusTerms,
    ];
  }

  function checkTerms(place: Place, text: string, facts: Fact[], outsideAllowed: OutsideAllowed): void {
    const own = ownTexts(place, facts);
    const outside = place.prose ? supportFrom([...own, ...outsideTexts]) : undefined;
    reportUntracedTerms(place, text, facts, supportFrom(own), outsideAllowed, outside);
  }

  // --- One line --------------------------------------------------------------

  function resolveFacts({ place, line }: PlacedLine, text: string, outsideAllowed: OutsideAllowed): Fact[] {
    if (line.factIds.length === 0 && !(place.mayCiteNothing && !claimsSomething(place, text, outsideAllowed))) {
      report("missing_fact_ids", place.where, "This line cites no fact. Cite the facts behind it, or remove the claim.");
    }
    const facts: Fact[] = [];
    for (const id of new Set(line.factIds)) {
      if (!Object.hasOwn(pack.facts, id)) {
        report("unknown_fact_id", place.where, `There is no fact "${id}". Cite one of the facts provided.`);
        continue;
      }
      const fact = pack.facts[id];
      if (!planned.has(id)) {
        report("fact_not_in_plan", place.where, `Fact ${id} is not in the plan. Use planned facts only.`);
      }
      if (place.scopes && !place.scopes.includes(fact.scope)) {
        report(
          "fact_scope_mismatch",
          place.where,
          `Fact ${id} belongs to ${fact.scope}, not here. Move the claim to that entry or cite a fact from ${place.scopes.join(" or ")}.`
        );
      }
      if (!isReadable(fact.text)) {
        report(
          "structure",
          place.where,
          `Fact ${id} is longer than the check reads (${limits.maxTextChars} characters, CV_CHECK_MAX_TEXT_CHARS), so it supports nothing here. Shorten the fact or raise the limit.`
        );
        continue;
      }
      if (fact.section !== undefined && !isReadable(fact.section)) {
        report(
          "structure",
          place.where,
          `The section heading of fact ${id} is longer than the check reads (${limits.maxTextChars} characters, CV_CHECK_MAX_TEXT_CHARS), so a status such as "proof of concept" could be missed. Shorten the heading or raise the limit.`
        );
      }
      const unreadable = unreadableCharacters(fact);
      if (unreadable.length > 0) {
        report(
          "structure",
          place.where,
          `Fact ${id} has ${unreadable.join(", ")}, which the check cannot compare. The fact itself needs plain characters; until then cite another one.`
        );
      }
      facts.push(fact);
    }
    return facts;
  }

  /**
   * A paragraph may cite nothing when no fact is needed: every number and
   * checked term is the company or role applied for, or stands in a sentence
   * that is not about the candidate and restates the job description or research.
   */
  function claimsSomething(place: Place, text: string, outsideAllowed: OutsideAllowed): boolean {
    const own = ownTexts(place, []);
    const outside = supportFrom([...own, ...outsideTexts]);
    const names = nameSpans(text, place.requestNames);
    const restated = (number: NumberSignal) =>
      numberInName(text, number, names) || outsideAllowed(number.start) && outsideNumbers.some((n) => numbersMatch(number, n));
    return (
      extractNumbers(text).some((number) => !number.wordOrdinal && !restated(number)) ||
      untracedTerms(withoutNames(text, place.requestNames), supportFrom(own), {}, outsideAllowed, outside).length > 0
    );
  }

  function checkLine(placed: PlacedLine): void {
    const { place, line } = placed;
    if (line.text.trim() === "") {
      report("structure", place.where, "This line is empty. Write it or remove it.");
      return;
    }
    if (!fits(place.where, line.text)) return;
    const text = normaliseText(line.text);
    const outsideAllowed = outsideAllowedIn(place, text);
    const cited = resolveFacts(placed, text, outsideAllowed);
    const facts = place.skillFactsCount ? cited : cited.filter((fact) => !isSkillListFact(fact));
    const flagged = checkAbsolutes(place.where, text, facts);
    checkNumbers(place, text, facts, flagged, outsideAllowed);
    checkTerms(place, text, facts, outsideAllowed);
    const person = place.impersonal ? FIRST_PERSON_I.exec(text) ?? FIRST_PERSON_OTHER.exec(text) : null;
    if (person) report("first_person_in_bullet", place.where, `Remove "${person[0]}": CV lines do not use the first person.`);
  }

  /** An entry built on a prototype, pilot, demo, staging or beta fact says so at least once. */
  function checkStatus(entry: PlacedLine[], heading?: string): void {
    // Each text is tested on its own, so no pattern is ever run over more than the limit.
    const says = (pattern: RegExp, text: string | undefined) =>
      text !== undefined && isReadable(text) && pattern.test(normaliseText(text));
    for (const { status, pattern } of statuses) {
      if (entry.some(({ line }) => says(pattern, line.text))) continue;
      const marks = (id: string) =>
        Object.hasOwn(pack.facts, id) && (says(pattern, pack.facts[id].section) || says(pattern, pack.facts[id].text));
      const source = entry.find(({ line }) => line.factIds.some(marks));
      const marked = source ?? (says(pattern, heading) ? entry[0] : undefined);
      if (!marked) continue;
      const factId = marked.line.factIds.find(marks);
      report(
        "status_qualifier_missing",
        marked.place.where,
        `${factId ? `Fact ${factId}` : "The project heading"} marks this work as "${status.label}". Say so at least once in this entry.`
      );
    }
  }

  function checkEntry(entry: PlacedLine[], heading?: string): void {
    entry.forEach(checkLine);
    checkStatus(entry, heading);
  }

  // --- The CV ----------------------------------------------------------------

  const cvPlace = (where: string, scopes: FactScope[] | undefined, ownNames: string[], checkFirstWord = false): Place => ({
    where, scopes, ownNames, checkFirstWord, requestNames: [], prose: false, skillFactsCount: false, impersonal: true, mayCiteNothing: false,
  });
  const bulletLines = (where: string, bullets: DraftLine[], scopes: FactScope[] | undefined, names: string[]): PlacedLine[] =>
    bullets.map((line, i) => ({ place: cvPlace(`${where}.b${i}`, scopes, names), line }));

  function checkRole(role: DraftRole, position: number): void {
    const source = pack.roles.find((r) => r.id === role.roleId);
    const where = roleWhere(pack, role.roleId, position);
    if (!source) report("unknown_role", where, `There is no role "${role.roleId}" in the master CV.`);
    else if (draft.cv.roles.findIndex((r) => r.roleId === role.roleId) < position) {
      report("structure", where, "This role appears twice. Merge the two entries.");
      return;
    }
    const planned = plan.roles.find((r) => r.roleId === role.roleId);
    if (source && planned?.treatment === "omit") {
      report("structure", where, "The plan leaves this role out, so it is not printed. Remove it from the draft.");
    }
    const scopes = source && [`role:${source.id}`, "global"];
    const names = source ? [source.title] : [];
    const bullets = role.bullets ?? [];
    const projects = role.projects ?? [];
    const isLine = planned?.treatment === "line";
    if (bullets.length === 0 && projects.length === 0 && !isLine) {
      report("structure", where, "This role has no bullets and no projects. Add at least one, or leave the role out.");
    }
    checkEntry([
      ...(role.blurb ? [{ place: cvPlace(`${where}.blurb`, scopes, names), line: role.blurb }] : []),
      ...bulletLines(where, bullets, scopes, names),
    ]);

    projects.forEach((project, i) => {
      const subrole = source?.subroles.find((sub) => sub.id === project.subroleId);
      const at = projectWhere(pack, role.roleId, project.subroleId, where, i);
      if (!subrole) report("unknown_id", at, `There is no project "${project.subroleId}" under this role.`);
      else if (projects.findIndex((p) => p.subroleId === project.subroleId) < i) {
        report("structure", at, "This project appears twice. Merge the two entries.");
        return;
      }
      if (subrole && planned && planned.treatment !== "omit" && !(planned.subroleIds ?? []).includes(subrole.id)) {
        report("structure", at, "The plan does not include this project. Remove it from the draft.");
      }
      if (project.bullets.length === 0) report("structure", at, "This project has no bullets. Add one, or leave the project out.");
      const projectScopes = scopes && subrole ? [...scopes, `project:${subrole.id}`] : undefined;
      checkEntry(
        [
          { place: cvPlace(`${at}.heading`, projectScopes, names, true), line: project.heading },
          ...(project.tech ? [{ place: cvPlace(`${at}.tech`, projectScopes, names, true), line: project.tech }] : []),
          ...bulletLines(at, project.bullets, projectScopes, names),
        ],
        subrole?.heading
      );
    });
  }

  function checkSideProjects(): void {
    const ids = draft.cv.sideProjects.map((project) => project.projectId);
    draft.cv.sideProjects.forEach((project, i) => {
      const source = pack.sideProjects.find((p) => p.id === project.projectId);
      const where = sideProjectWhere(pack, project.projectId, i);
      if (!source) report("unknown_id", where, `There is no side project "${project.projectId}" in the master CV.`);
      else if (ids.indexOf(project.projectId) < i) {
        report("structure", where, "This project appears twice. Merge the two entries.");
        return;
      }
      if (source && !plan.sideProjectIds.includes(source.id)) {
        report("structure", where, "The plan does not include this side project. Remove it from the draft.");
      }
      if (project.bullets.length === 0) report("structure", where, "This project has no bullets. Add one, or leave the project out.");
      checkEntry(bulletLines(where, project.bullets, source && [`side:${source.id}`, "global"], source ? [source.name] : []));
    });
  }

  // Skill facts are left out: their items are compared one by one, so `React Native` does not vouch for `React`.
  const wordedFacts = supportFrom(plannedFacts.filter((fact) => fact.kind !== "skill").map((fact) => fact.text));
  const { packSkills, isListed } = skillLookup(pack, supportFrom);
  // A fact that names the skill is enough here. Whether it says the candidate used it is the verify step's question (`skillsFromFacts`).
  const isKnownSkill = (text: string): boolean => isListed(text) || wordedFacts.hasPhrase(text);

  const plainForm = (text: string) => normaliseText(text).trim().toLowerCase();

  /**
   * Text that cites no fact states no number and no absolute. `ownValues` are
   * the values the pack or the request has for this field; the whole text has
   * to be one of them. Whole names of the request are read as names.
   */
  function checkUncited(where: string, text: string, ownValues: string[], names: string[]): void {
    if (ownValues.some((value) => plainForm(value) === plainForm(text))) return;
    const scanned = withoutNames(text, names);
    const flagged = checkAbsolutes(where, scanned, []);
    const spans = nameSpans(text, names);
    for (const number of extractNumbers(text)) {
      if (number.wordOrdinal || isInside(number, flagged) || numberInName(text, number, spans)) continue;
      report(
        number.isYear ? "year_untraced" : "number_untraced",
        where,
        `"${number.raw}" may not stand here: this text cites no fact. Remove it, or say it in a line that cites one.`
      );
    }
  }

  function checkSkillGroup(group: DraftSkillGroup, i: number): void {
    const where = `cv.skills.${i}`;
    if (group.category.trim() === "" || group.items.length === 0) {
      report("structure", where, "This skill group needs a category and at least one skill.");
    }
    checkUncited(where, normaliseText(group.category), pack.skills.map((known) => known.category), []);
    const labels = supportFrom([
      ...pack.skills.flatMap((known) => [known.category, ...known.items]),
      ...plannedFacts.map((fact) => fact.text),
    ]);
    for (const term of untracedTerms(group.category, labels, { includeInitial: false })) {
      // Ordinary title-case labels ("Tools", "Ways of Working") are not claims.
      const isName = term.strong || extractTerms(term.text.toLowerCase(), config.terms, { watch: jobTerms }).length > 0;
      if (isName) report("term_untraced", where, `The label uses "${term.text}", which is in no planned fact or master CV skill. Rename the group.`);
    }
    for (const item of group.items) {
      checkUncited(where, normaliseText(item), [...packSkills, ...(config.terms.knownTools ?? [])], []);
      const parts = skillParts(item);
      if (isKnownSkill(item) || (parts.length > 1 && parts.every(isKnownSkill))) continue;
      report("skill_untraced", where, `"${item}" is not in the master CV skills or any planned fact. Remove it.`);
    }
  }

  /**
   * The headline describes the candidate, so the job description is not a
   * source. It may use the role title the request names (or the plan's, when
   * the job text has it), the titles and project headings of the roles the
   * plan keeps, the planned facts and the master CV skills. It cites nothing,
   * so it states no number unless it is one of those titles.
   */
  function checkHeadline(headline: string): void {
    const where = "cv.headline";
    if (headline.trim() === "") {
      report("structure", where, "The CV needs a headline.");
      return;
    }
    if (!fits(where, headline)) return;
    const text = normaliseText(headline);
    const kept = new Set(plan.roles.filter((role) => role.treatment !== "omit").map((role) => role.roleId));
    const titles = pack.roles
      .filter((role) => kept.has(role.id))
      .flatMap((role) => [role.title, ...role.subroles.map((sub) => sub.heading)]);
    const own = supportFrom([
      ...titles,
      ...plannedFacts.map((fact) => fact.text),
      ...pack.skills.flatMap((group) => group.items),
    ]);
    const place: Place = { ...cvPlace(where, undefined, [], true), requestNames: roleNames };
    const ownTitles = titles.flatMap((title) => [title, title.split(",")[0]]);
    checkUncited(where, text, [...roleNames, ...ownTitles], roleNames);
    reportUntracedTerms(place, text, plannedFacts, own, NEVER_OUTSIDE);
  }

  function checkCv(): void {
    const { cv } = draft;
    const omitted = new Set(ctx.roleKind?.omitSections ?? []);
    checkHeadline(cv.headline);
    if (!omitted.has("summary")) {
      const place: Place = { ...cvPlace("cv.summary", undefined, []), impersonal: false, skillFactsCount: true };
      checkEntry([{ place, line: cv.summary }]);
    }
    // A role prints when the master CV has it and the plan keeps it; any other drafted role is left off the page.
    const left = new Set(plan.roles.filter((role) => role.treatment === "omit").map((role) => role.roleId));
    // With a role kind, what prints is the builder's own selection, so the check and the page cannot disagree:
    // a kind whose sections do not show experience prints no role, whatever the draft holds.
    const prints = ctx.roleKind
      ? printedDraft(draft, plan, pack, ctx.roleKind).cv.roles.length > 0
      : cv.roles.some((role) => !left.has(role.roleId) && pack.roles.some((known) => known.id === role.roleId));
    if (!prints && !omitted.has("experience")) report("structure", "cv.roles", "The CV needs at least one role that the plan keeps.");
    cv.roles.forEach(checkRole);
    // A role the plan keeps and the draft leaves out prints nothing: a silent gap in the employment history.
    // With no kept role at all, the one error above says so.
    if (prints && !omitted.has("experience")) {
      for (const planned of plan.roles) {
        const kept = !left.has(planned.roleId) && pack.roles.some((known) => known.id === planned.roleId);
        if (kept && !cv.roles.some((role) => role.roleId === planned.roleId)) {
          report("structure", `cv.${planned.roleId}`, "The plan keeps this role, but the draft leaves it out. Add it.");
        }
      }
    }
    checkSideProjects();
    if (cv.skills.length === 0 && !omitted.has("skills")) report("structure", "cv.skills", "The CV needs a skills section.");
    cv.skills.forEach(checkSkillGroup);
    cv.educationIds.forEach((id, i) => {
      if (!pack.education.some((entry) => entry.id === id)) {
        report("unknown_id", `cv.education.${i}`, `There is no education entry "${id}" in the master CV.`);
      }
    });
    cv.certificationIds.forEach((id, i) => {
      if (!pack.certifications.some((entry) => entry.id === id)) {
        report("unknown_id", `cv.certifications.${i}`, `There is no certification "${id}" in the master CV.`);
      }
    });
  }

  // --- Letter and reply ------------------------------------------------------

  const prosePlace = (where: string, mayCiteNothing: boolean): Place => ({
    where, mayCiteNothing, ownNames: [], requestNames: [...companyNames, ...roleNames], prose: true, skillFactsCount: true, impersonal: false, checkFirstWord: false,
  });

  function checkSalutation(where: string, raw: string): void {
    if (raw.trim() === "") {
      report("structure", where, "The letter needs this line.");
      return;
    }
    if (!fits(where, raw)) return;
    const text = normaliseText(raw);
    const place = { ...prosePlace(where, true), ownNames: config.terms.salutation };
    const outsideAllowed = outsideAllowedIn(place, text);
    checkUncited(where, text, [], place.requestNames);
    checkTerms(place, text, [], outsideAllowed);
  }

  // --- Rules for every string that can be printed ------------------------------

  // Dots and hyphens can be part of an id (including a document slug) or separate two ids.
  const factIds = Object.keys(pack.facts).map(escapeRegExp);
  const printedId = factIds.length === 0 ? undefined :
    compilePattern(`(?<![\\p{L}\\p{N}])(?:${factIds.join("|")})(?![\\p{L}\\p{N}])`);
  /** A fact id or a bracketed placeholder left in the text, as it is written there. */
  function leftover(text: string): string | undefined {
    const bracket = /[[\]{}]/.exec(text)?.[0];
    if (bracket !== undefined) return bracket;
    return printedId?.exec(text)?.[0];
  }

  /**
   * The builders refuse text with Markdown, HTML or a list mark instead of printing it
   * (`toPrintableText`). Said here first, so the reviser can fix it before a document is built.
   * Brackets and braces have their own message above. The reply is not built into a document.
   */
  function checkBuildable(where: string, text: string): void {
    const reasons = unprintableReasons(text.replace(/\s+/g, " ").trim()).filter((reason) => reason !== "bracket");
    if (reasons.length === 0) return;
    report(
      "structure",
      where,
      `The text at ${where} cannot be printed as written: it ${reasons.map((reason) => UNPRINTABLE[reason]).join(", and it ")}. Write plain text, with no Markdown, HTML or list marks.`
    );
  }

  function checkPrintable(): void {
    const layout = ctx.roleKind ? { plan, roleKind: ctx.roleKind } : undefined;
    for (const { where, text, source, factIds: citedIds = [] } of citedStrings(draft, pack, layout)) {
      if (text.trim() === "" || !fits(where, text)) continue;
      const odd = disallowedCharacters(text, extraCharacters);
      if (odd.length > 0) {
        report(
          "structure",
          where,
          `The text at ${where} has ${odd.join(", ")}, which may not be printed. Use plain letters, digits and punctuation, on one line.`
        );
      }
      const normalised = normaliseText(text);
      const left = leftover(normalised);
      if (left !== undefined) {
        const subject = source === "pack" ? "The master CV text printed here has" : "Remove";
        report("structure", where, `${subject} "${left}": fact ids, brackets and braces are never printed.`);
      }
      const scopes = new Set(citedIds.map((id) => (Object.hasOwn(pack.facts, id) ? pack.facts[id].scope : undefined)));
      for (const { rule, pattern } of banned) {
        if (rule.scope !== undefined && !scopes.has(rule.scope)) continue;
        const match = pattern.exec(normalised);
        if (!match) continue;
        const quote = match[0].trim();
        if (source === "draft") report(BANNED_CODES[rule.kind], where, `Remove "${quote}". ${rule.reason}`);
        else {
          // The model cannot fix master CV text; a client name or banned claim there still blocks, a style phrase warns.
          const severity: IssueSeverity = rule.kind === "phrase" ? "warn" : "error";
          report(BANNED_CODES[rule.kind], where, `The master CV text printed here has "${quote}". ${rule.reason}`, severity);
        }
      }
      if (source !== "draft") continue;
      if (where !== "reply") checkBuildable(where, text);
      for (const { topic, pattern } of topics) {
        const match = pattern.exec(normalised);
        if (match) report("conditional_topic", where, `Remove "${match[0]}": ${topic.label} belong here only when the job asks for them.`);
      }
    }
  }

  checkCv();
  if (draft.letter) {
    const { greeting, paragraphs, closing } = draft.letter;
    checkSalutation("letter.greeting", greeting);
    if (paragraphs.length === 0) report("structure", "letter", "The letter has no paragraphs.");
    checkEntry(paragraphs.map((line, i) => ({ place: prosePlace(`letter.p${i}`, true), line })));
    checkSalutation("letter.closing", closing);
  }
  if (draft.reply) checkEntry([{ place: prosePlace("reply", false), line: draft.reply }]);
  checkPrintable();
  return issues;
}

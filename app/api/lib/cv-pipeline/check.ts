/**
 * Code check of a draft against its cited facts (plan section "Rules the code
 * check enforces"). Pure: no I/O, no logging, no model.
 *
 * `Issue.where` is safe to log, so ids that do not resolve appear by position
 * (`cv.roles.2`), never as the text the model wrote. Positions are 0-based.
 */
import type { CheckConfig } from "./check-config";
import {
  buildSupport,
  compilePattern,
  extractJobTerms,
  extractNumbers,
  extractTerms,
  hedgeClassesFor,
  isTimeQuantity,
  normaliseText,
  numbersMatch,
  phrasePattern,
  type HedgeClass,
  type NumberSignal,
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
  Pack,
  Plan,
  RoleKind,
} from "./types";

export interface CheckContext {
  jobDescription: string;
  research?: string;
  config: CheckConfig;
  roleKind?: RoleKind;
}

/** Where a line stands and what it may lean on. */
interface Place {
  where: string;
  /** Scopes the line may cite; undefined means any planned fact. */
  scopes?: FactScope[];
  /** Names the line may use without a fact: its own employer or project. */
  ownNames: string[];
  /** Letter and reply may restate the job description and research. */
  outsideSources: boolean;
  /** Bullets, blurbs and headings avoid the first person. */
  impersonal: boolean;
  /** Headings and technology lines: the first word can be a name too. */
  checkFirstWord: boolean;
  /** Letter paragraphs that claim nothing may cite nothing. */
  mayCiteNothing: boolean;
}

interface PlacedLine { place: Place; line: DraftLine }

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
/** Characters before a number searched for a duration word such as "over". */
const DURATION_LOOK_BACK_CHARS = 20;
const MAX_SUGGESTED_FACTS = 3;

export function checkDraft(draft: Draft, plan: Plan, pack: Pack, ctx: CheckContext): Issue[] {
  const { config } = ctx;
  const issues: Issue[] = [];
  const report = (code: IssueCode, where: string, message: string) => {
    if (!issues.some((i) => i.code === code && i.where === where && i.message === message)) {
      issues.push({ code, severity: "error", where, message });
    }
  };

  const planned = new Set(plan.factIds);
  const allFacts = Object.values(pack.facts);
  const plannedFacts = allFacts.filter((fact) => planned.has(fact.id));
  const jobTerms = extractJobTerms(ctx.jobDescription, config.terms);
  const packNames = extractJobTerms(allFacts.map((fact) => fact.text).join("\n"), config.terms);
  const outsideTexts = [ctx.jobDescription, ctx.research ?? "", plan.company];
  const outsideNumbers = outsideTexts.flatMap(extractNumbers);

  const banned = [...config.bannedPhrases, ...pack.banned].map((rule) => ({ rule, pattern: compilePattern(rule.pattern) }));
  const absolutes = config.absolutes.map((rule) => ({ id: rule.id, pattern: compilePattern(rule.pattern, "g") }));
  const topics = config.conditionalTopics
    .filter((topic) => {
      const jobAsks = compilePattern(topic.jobPattern).test(normaliseText(ctx.jobDescription));
      return !(jobAsks && (topic.planFlag === undefined || plan[topic.planFlag]));
    })
    .map((topic) => ({ topic, pattern: compilePattern(topic.mention) }));
  const statuses = config.qualifiers.status.map((status) => ({
    status,
    pattern: compilePattern(status.terms.map(phrasePattern).join("|")),
  }));

  // --- Reading facts ---------------------------------------------------------

  function absoluteClaims(text: string): { key: string; quote: string; start: number; end: number }[] {
    return absolutes.flatMap(({ id, pattern }) =>
      [...text.matchAll(pattern)].map((match) => ({
        key: `${id}:${(match.groups?.noun ?? "").toLowerCase().replace(/s$/, "")}`,
        quote: match[0],
        start: match.index!,
        end: match.index! + match[0].length,
      }))
    );
  }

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
    // A skills list proves the skill, not that it was used in this job, so never suggest citing it.
    const usable = others.filter(
      (fact) => fact.kind !== "skill" && planned.has(fact.id) && (!place.scopes || place.scopes.includes(fact.scope))
    );
    const ids = (facts: Fact[]) => facts.slice(0, MAX_SUGGESTED_FACTS).map((fact) => fact.id).join(", ");
    if (usable.length > 0) return ` It is in ${ids(usable)}: cite that fact if the line is about it, otherwise remove it.`;
    if (others.length > 0 && others.every((fact) => fact.kind === "skill")) {
      return " The skills list has it, but nothing shows it was used here. Remove it.";
    }
    if (others.length > 0) return ` It is only in ${ids(others)}, which this line may not cite. Remove it.`;
    return " No fact has it. Remove it.";
  }

  // --- Rules for any text ----------------------------------------------------

  function checkWording(where: string, text: string): void {
    const normalised = normaliseText(text);
    for (const { rule, pattern } of banned) {
      const match = pattern.exec(normalised);
      if (match) report(BANNED_CODES[rule.kind], where, `Remove "${match[0].trim()}". ${rule.reason}`);
    }
    for (const { topic, pattern } of topics) {
      const match = pattern.exec(normalised);
      if (match) report("conditional_topic", where, `Remove "${match[0]}": ${topic.label} belong here only when the job asks for them.`);
    }
  }

  function checkAbsolutes(where: string, text: string, facts: Fact[]): { start: number; end: number }[] {
    const unsupported = absoluteClaims(text).filter((claim) => !facts.some((fact) => signalsOf(fact).absolutes.has(claim.key)));
    for (const claim of unsupported) {
      report("absolute_unsupported", where, `"${claim.quote}" is an absolute that no cited fact states. Say only what the fact says.`);
    }
    return unsupported;
  }

  function checkNumbers(place: Place, text: string, facts: Fact[], skip: { start: number; end: number }[]): void {
    const numbers = extractNumbers(text);
    const factsCountOrdinals = facts.some((fact) =>
      signalsOf(fact).numbers.some((n) => n.readings[0].unit === "ordinal" && !n.wordOrdinal)
    );
    numbers.forEach((number, index) => {
      if (number.wordOrdinal && !factsCountOrdinals) return;
      // `zero downtime` is already reported as an absolute.
      if (skip.some((span) => number.start < span.end && number.end > span.start)) return;
      const has = (fact: Fact) => signalsOf(fact).numbers.some((n) => numbersMatch(number, n));
      const sources = facts.filter(has);
      if (sources.length === 0) {
        if (place.outsideSources && outsideNumbers.some((n) => numbersMatch(number, n))) return;
        report(
          number.isYear ? "year_untraced" : "number_untraced",
          place.where,
          `"${number.raw}" is not in any cited fact.${elsewhere(place, facts, has)}`
        );
        return;
      }
      checkHedges(place, text, numbers, index, sources);
    });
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
    for (const hedge of classes.filter((c) => hedgedBy.has(c.id) && !lineHedges.has(c.id))) {
      report(
        "qualifier_dropped",
        place.where,
        `Fact ${hedgedBy.get(hedge.id)} qualifies "${number.raw}" (as in "${hedge.label}"). Put a qualifier of that kind next to the number.`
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
    const before = text.slice(Math.max(0, number.start - DURATION_LOOK_BACK_CHARS), number.start);
    return (hedge.durationWords ?? []).some((word) => compilePattern(phrasePattern(word)).test(before));
  }

  function untracedTerms(text: string, support: TermSupport, options: TermOptions): Term[] {
    const watched = { ...options, watch: jobTerms, watchInitial: packNames };
    return extractTerms(text, config.terms, watched).filter((term) => !support.has(term.key));
  }

  function checkTerms(place: Place, text: string, facts: Fact[]): void {
    const support = supportFrom([
      ...facts.map((fact) => fact.text),
      ...place.ownNames,
      ...namesBehind(facts),
      pack.name,
      // Calling work a POC or a beta lowers the claim, so it needs no source.
      ...config.qualifiers.status.flatMap((status) => status.terms),
      ...(place.outsideSources ? outsideTexts : []),
    ]);
    const groups: Term[][] = [];
    for (const term of untracedTerms(text, support, { includeInitial: place.checkFirstWord })) {
      const group = groups[groups.length - 1];
      const previous = group?.[group.length - 1];
      if (previous && previous.index === term.index - 1 && /^[\s-]*$/.test(text.slice(previous.end, term.start))) group.push(term);
      else groups.push([term]);
    }
    for (const group of groups) {
      const name = text.slice(group[0].start, group[group.length - 1].end);
      const has = (fact: Fact) => group.every((term) => supportFrom([fact.text]).has(term.key));
      report("term_untraced", place.where, `"${name}" is not in any cited fact.${elsewhere(place, facts, has)}`);
    }
  }

  // --- One line --------------------------------------------------------------

  function resolveFacts({ place, line }: PlacedLine, text: string): Fact[] {
    if (line.factIds.length === 0 && !(place.mayCiteNothing && !claimsSomething(text))) {
      report("missing_fact_ids", place.where, "This line cites no fact. Cite the facts behind it, or remove the claim.");
    }
    const facts: Fact[] = [];
    for (const id of new Set(line.factIds)) {
      if (!Object.hasOwn(pack.facts, id)) {
        report("unknown_fact_id", place.where, `There is no fact "${id}". Cite one of the facts provided.`);
        continue;
      }
      const fact = pack.facts[id];
      facts.push(fact);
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
    }
    return facts;
  }

  /** Naming the company and the job being applied for is not a claim about the candidate. */
  function claimsSomething(text: string): boolean {
    const neutral = supportFrom([plan.company, plan.jobTitle, pack.name]);
    return extractNumbers(text).some((n) => !n.wordOrdinal) || untracedTerms(text, neutral, {}).length > 0;
  }

  function checkLine(placed: PlacedLine): void {
    const { place, line } = placed;
    const text = normaliseText(line.text);
    if (text.trim() === "") {
      report("structure", place.where, "This line is empty. Write it or remove it.");
      return;
    }
    const facts = resolveFacts(placed, text);
    const flagged = checkAbsolutes(place.where, text, facts);
    checkNumbers(place, text, facts, flagged);
    checkTerms(place, text, facts);
    checkWording(place.where, text);
    const person = place.impersonal ? FIRST_PERSON_I.exec(text) ?? FIRST_PERSON_OTHER.exec(text) : null;
    if (person) report("first_person_in_bullet", place.where, `Remove "${person[0]}": CV lines do not use the first person.`);
  }

  /** An entry built on a prototype, pilot, demo, staging or beta fact says so at least once. */
  function checkStatus(entry: PlacedLine[], heading?: string): void {
    const written = normaliseText(entry.map(({ line }) => line.text).join("\n"));
    for (const { status, pattern } of statuses) {
      if (pattern.test(written)) continue;
      const marks = (id: string) =>
        Object.hasOwn(pack.facts, id) && pattern.test(normaliseText(`${pack.facts[id].section ?? ""}\n${pack.facts[id].text}`));
      const source = entry.find(({ line }) => line.factIds.some(marks));
      const marked = source ?? (heading !== undefined && pattern.test(normaliseText(heading)) ? entry[0] : undefined);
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
    where, scopes, ownNames, checkFirstWord, outsideSources: false, impersonal: true, mayCiteNothing: false,
  });
  const bulletLines = (where: string, bullets: DraftLine[], scopes: FactScope[] | undefined, names: string[]): PlacedLine[] =>
    bullets.map((line, i) => ({ place: cvPlace(`${where}.b${i}`, scopes, names), line }));

  function checkRole(role: DraftRole, position: number): void {
    const source = pack.roles.find((r) => r.id === role.roleId);
    const where = source ? `cv.${source.id}` : `cv.roles.${position}`;
    if (!source) report("unknown_role", where, `There is no role "${role.roleId}" in the master CV.`);
    else if (draft.cv.roles.findIndex((r) => r.roleId === role.roleId) < position) {
      report("structure", where, "This role appears twice. Merge the two entries.");
      return;
    }
    const scopes = source && [`role:${source.id}`, "global"];
    const names = source ? [source.title] : [];
    const bullets = role.bullets ?? [];
    const projects = role.projects ?? [];
    const isLine = plan.roles.some((r) => r.roleId === role.roleId && r.treatment === "line");
    if (bullets.length === 0 && projects.length === 0 && !isLine) {
      report("structure", where, "This role has no bullets and no projects. Add at least one, or leave the role out.");
    }
    checkEntry([
      ...(role.blurb ? [{ place: cvPlace(`${where}.blurb`, scopes, names), line: role.blurb }] : []),
      ...bulletLines(where, bullets, scopes, names),
    ]);

    projects.forEach((project, i) => {
      const subrole = source?.subroles.find((sub) => sub.id === project.subroleId);
      const at = subrole ? `cv.${subrole.id}` : `${where}.projects.${i}`;
      if (!subrole) report("unknown_id", at, `There is no project "${project.subroleId}" under this role.`);
      else if (projects.findIndex((p) => p.subroleId === project.subroleId) < i) {
        report("structure", at, "This project appears twice. Merge the two entries.");
        return;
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
      const where = source ? `cv.${source.id}` : `cv.projects.${i}`;
      if (!source) report("unknown_id", where, `There is no side project "${project.projectId}" in the master CV.`);
      else if (ids.indexOf(project.projectId) < i) {
        report("structure", where, "This project appears twice. Merge the two entries.");
        return;
      }
      if (project.bullets.length === 0) report("structure", where, "This project has no bullets. Add one, or leave the project out.");
      checkEntry(bulletLines(where, project.bullets, source && [`side:${source.id}`, "global"], source ? [source.name] : []));
    });
  }

  // Skill facts are left out: their items are compared one by one, so `React Native` does not vouch for `React`.
  const wordedFacts = supportFrom(plannedFacts.filter((fact) => fact.kind !== "skill").map((fact) => fact.text));
  const skillParts = (item: string) => item.split(/[(),/]|\s+(?:and|&)\s+/).map((part) => part.trim()).filter(Boolean);
  const packSkills = pack.skills.flatMap((group) => group.items.flatMap((item) => [item, ...skillParts(item)]));

  function isKnownSkill(text: string): boolean {
    const same = (known: string) => supportFrom([known]).hasPhrase(text) && supportFrom([text]).hasPhrase(known);
    return packSkills.some(same) || wordedFacts.hasPhrase(text);
  }

  function checkSkillGroup(group: DraftSkillGroup, i: number): void {
    const where = `cv.skills.${i}`;
    if (group.category.trim() === "" || group.items.length === 0) {
      report("structure", where, "This skill group needs a category and at least one skill.");
    }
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
      const parts = skillParts(item);
      if (isKnownSkill(item) || (parts.length > 1 && parts.every(isKnownSkill))) continue;
      report("skill_untraced", where, `"${item}" is not in the master CV skills or any planned fact. Remove it.`);
    }
    checkWording(where, [group.category, ...group.items].join("\n"));
  }

  function checkCv(): void {
    const { cv } = draft;
    const omitted = new Set(ctx.roleKind?.omitSections ?? []);
    if (cv.headline.trim() === "") report("structure", "cv.headline", "The CV needs a headline.");
    else {
      const text = normaliseText(cv.headline);
      const titles = pack.roles.map((role) => role.title);
      const place: Place = { ...cvPlace("cv.headline", undefined, titles, true), outsideSources: true };
      const flagged = checkAbsolutes(place.where, text, plannedFacts);
      // Terms may come from the job; numbers describe the candidate, so they may not.
      checkNumbers({ ...place, outsideSources: false }, text, plannedFacts, flagged);
      checkTerms(place, text, plannedFacts);
      checkWording(place.where, text);
    }
    if (!omitted.has("summary")) {
      checkEntry([{ place: { ...cvPlace("cv.summary", undefined, []), impersonal: false }, line: cv.summary }]);
    }
    if (cv.roles.length === 0 && !omitted.has("experience")) report("structure", "cv.roles", "The CV needs at least one role.");
    cv.roles.forEach(checkRole);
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
    where, mayCiteNothing, ownNames: [], outsideSources: true, impersonal: false, checkFirstWord: false,
  });

  function checkSalutation(where: string, text: string): void {
    if (text.trim() === "") {
      report("structure", where, "The letter needs this line.");
      return;
    }
    const normalised = normaliseText(text);
    const place = { ...prosePlace(where, true), ownNames: config.terms.salutation };
    checkNumbers(place, normalised, [], []);
    checkTerms(place, normalised, []);
    checkWording(where, normalised);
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
  return issues;
}

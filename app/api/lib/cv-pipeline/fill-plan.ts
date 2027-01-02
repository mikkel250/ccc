/**
 * Gives a plan with too little material more of the candidate's own facts.
 * The writer and the one revision may use planned facts only, so a planner
 * that picks a few facts per role makes a thin CV nothing later can mend.
 *
 * It only widens what the writer may choose from: the added facts are held to
 * the same checks as the planner's, and no treatment, order or project changes.
 */
import { countWords } from "./printable";
import type { Fact, Pack, Plan, RoleKind, RoleTreatment } from "./types";

const PERCENT = 100;

/**
 * The plan with unplanned facts added until its facts for experience hold
 * `minPercent` of the role kind's target CV words, there are `maxFacts`, or
 * none are left. Facts come from the roles at `full`, then those at
 * `condensed`, in source order: the role's own and those of the projects the
 * plan shows, never of a role at `line` or `omit`.
 *
 * Two things need the planner's judgement, so a role or project with either
 * gives nothing here: a note, which is a condition on use, and fact-file
 * lines, which may correct another fact of the same role or project. Such
 * facts are used only when the planner, who reads both, chose them.
 */
export function fillPlan(plan: Plan, pack: Pack, roleKind: RoleKind, limits: { minPercent: number; maxFacts: number }): Plan {
  if (!roleKind.sectionOrder.includes("experience") || roleKind.omitSections.includes("experience")) return plan;
  const facts = Object.values(pack.facts);
  const factsOf = (treatment: RoleTreatment): Fact[] => {
    const scopes = new Set(
      plan.roles
        .filter((role) => role.treatment === treatment)
        .flatMap((role) => [`role:${role.roleId}`, ...(role.subroleIds ?? []).map((subroleId) => `project:${subroleId}`)])
    );
    return facts.filter((fact) => scopes.has(fact.scope));
  };
  const printable = [...factsOf("full"), ...factsOf("condensed")];
  const planned = new Set(plan.factIds);
  const needsJudgement = new Set(facts.filter((fact) => fact.note || fact.kind === "doc").map((fact) => fact.scope));

  const wanted = (roleKind.targetCvWords * limits.minPercent) / PERCENT;
  let words = printable.filter((fact) => planned.has(fact.id)).reduce((sum, fact) => sum + countWords(fact.text), 0);
  const added: string[] = [];
  for (const fact of printable) {
    if (words >= wanted || planned.size + added.length >= limits.maxFacts) break;
    if (planned.has(fact.id) || needsJudgement.has(fact.scope)) continue;
    added.push(fact.id);
    words += countWords(fact.text);
  }
  return added.length > 0 ? { ...plan, factIds: [...plan.factIds, ...added] } : plan;
}

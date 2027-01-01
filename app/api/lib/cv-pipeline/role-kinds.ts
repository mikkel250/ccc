/** Loads and validates the role-kind files (`config/cv/role-kinds/*.json`). */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { getEnvString } from "../../../../lib/env";
import { ServiceError } from "../errors";
import type { CvSectionId, RoleKind } from "./types";

const SECTION_IDS: readonly CvSectionId[] = [
  "summary", "experience", "projects", "skills", "education", "certifications",
];

export function getRoleKindsDir(): string {
  return getEnvString("CV_ROLE_KINDS_DIR", "config/cv/role-kinds")!;
}

function isSectionId(value: unknown): value is CvSectionId {
  return SECTION_IDS.some((id) => id === value);
}

function parseRoleKind(value: unknown, file: string): RoleKind {
  const fail = (field: string, expected: string): never => {
    throw new ServiceError(`Role kind ${file}: ${field} must be ${expected}`);
  };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail("the file", "a JSON object");
  const fields = new Map<string, unknown>(Object.entries(value));

  const text = (field: string): string => {
    const found = fields.get(field);
    return typeof found === "string" && found.trim() !== "" ? found : fail(field, "non-empty text");
  };
  const count = (field: string): number => {
    const found = fields.get(field);
    return typeof found === "number" && Number.isInteger(found) && found > 0
      ? found
      : fail(field, "a positive whole number");
  };
  const sections = (field: string): CvSectionId[] => {
    const found = fields.get(field);
    return Array.isArray(found) && found.every(isSectionId) && new Set(found).size === found.length
      ? found
      : fail(field, `a list without repeats of: ${SECTION_IDS.join(", ")}`);
  };

  const labels = fields.get("contactLinkLabels");
  if (labels !== undefined && (!Array.isArray(labels) || !labels.every((label) => typeof label === "string" && label.trim() !== ""))) {
    return fail("contactLinkLabels", "a list of non-empty labels");
  }
  const omitSections = sections("omitSections");
  const sectionOrder = sections("sectionOrder");
  // The summary has a fixed place under the headline, so an order that leaves it out would print it all the same.
  if (!sectionOrder.includes("summary") && !omitSections.includes("summary")) {
    return fail("sectionOrder", "a list that holds summary, unless omitSections leaves the summary out");
  }
  // A CV with no role is never what a kind means by accident: leaving experience out is said by name.
  if (!sectionOrder.includes("experience") && !omitSections.includes("experience")) {
    return fail("sectionOrder", "a list that holds experience, unless omitSections leaves experience out");
  }
  return {
    id: text("id"),
    label: text("label"),
    describes: text("describes"),
    lead: text("lead"),
    condense: text("condense"),
    ...(fields.has("experienceHeading") ? { experienceHeading: text("experienceHeading") } : {}),
    ...(fields.has("additionalExperienceHeading") ? { additionalExperienceHeading: text("additionalExperienceHeading") } : {}),
    ...(labels !== undefined ? { contactLinkLabels: labels } : {}),
    omitSections,
    sectionOrder,
    maxCvPages: count("maxCvPages"),
    targetCvWords: count("targetCvWords"),
    targetLetterWords: count("targetLetterWords"),
  };
}

export async function loadRoleKinds(dir: string = getRoleKindsDir()): Promise<RoleKind[]> {
  const names = await fs.readdir(dir).catch((): string[] => []);
  const files = names.filter((name) => name.endsWith(".json"));
  if (files.length === 0) throw new ServiceError("No role kinds found in the role-kinds folder");

  const kinds = await Promise.all(
    files.map(async (file) => {
      let value: unknown;
      try {
        value = JSON.parse(await fs.readFile(join(dir, file), "utf8"));
      } catch (cause) {
        throw new ServiceError(`Role kind ${file} is missing or is not valid JSON`, { cause });
      }
      return parseRoleKind(value, file);
    })
  );
  const ids = kinds.map((kind) => kind.id);
  const repeated = ids.find((id, i) => ids.indexOf(id) !== i);
  if (repeated !== undefined) throw new ServiceError(`Role kind id "${repeated}" is used more than once`);
  return kinds.sort((a, b) => (a.id < b.id ? -1 : 1));
}

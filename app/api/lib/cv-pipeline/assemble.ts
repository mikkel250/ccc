/**
 * Draft plus pack to what gets printed. Names, contact details, job titles,
 * years, project names, links, education and certifications are copied from
 * the pack by id; the model's text supplies the headline, summary, blurbs,
 * project headings, bullets, skills and the letter. Fact ids and priorities
 * stop here.
 *
 * Tolerant by design: an id the pack does not have is left out, not thrown.
 * The code check reports it, and the draft is still returned for review.
 */
import { foldWhiteSpace, isPrintableLink } from "./printable";
import type { PrintableCv, PrintableLetter, PrintableRole, PrintableSection } from "./printable";
import type { CvSectionId, Draft, DraftLine, DraftRole, DraftSideProject, Pack, PackRole, Plan, RoleKind } from "./types";

/** The printed CV as JSON, with the master CV's field names. A role may hold bullets, named projects, both or neither. */
export interface CuratedCv {
  name: string;
  contact: Pack["contact"];
  headline: string;
  summary: string[];
  skills: { category: string; items: string }[];
  experience: {
    title: string;
    dates: string;
    blurb?: string;
    bullets?: string[];
    subroles?: { heading: string; tech?: string; bullets: string[] }[];
  }[];
  projects?: { name: string; linkLabel?: string; linkUrl?: string; bullets: string[] }[];
  education: string[];
  certifications?: string[];
}

export interface AssembledDocuments {
  cv: PrintableCv;
  letter?: PrintableLetter;
  /** Greeting, paragraphs, closing and name as plain text. */
  letterText?: string;
  curatedJson: CuratedCv;
}

const CONTACT_SEPARATOR = " | ";
const SKILL_SEPARATOR = ", ";

const HAS_HTTP_SCHEME = /^https?:\/\//i;
/** A host with a dot, then an optional path; nothing a URL may not hold. */
const BARE_WEB_ADDRESS = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#][^\s<>"{}|\\^`[\]]*)?$/i;

/**
 * Link target the builders accept: an http(s) URL. A bare web address
 * (`site.example/me`) gets `https://`; anything else (mail, other schemes,
 * text) becomes empty, and the label prints as plain text.
 */
function webUrl(raw: string): string {
  const url = raw.trim();
  const candidate = HAS_HTTP_SCHEME.test(url) ? url : BARE_WEB_ADDRESS.test(url) ? `https://${url}` : "";
  return isPrintableLink(candidate) ? candidate : "";
}

/**
 * The site a web address names: its host name without `www.` and without the
 * final suffix (`www.site.example/me` gives `site`), in lower case. It is
 * read from the parsed host, so a name in a path, a query or a longer host
 * (`site.other.example`) never counts. Empty when `raw` is not a web address.
 */
function siteName(raw: string): string {
  const url = webUrl(raw);
  if (url === "") return "";
  // `webUrl` returns only what `isPrintableLink` passed, and that parses.
  const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  const suffixAt = host.lastIndexOf(".");
  return suffixAt > 0 ? host.slice(0, suffixAt) : "";
}

/** Only copied prose gets this edit. Never rewrite a link target, address or model claim. */
function copiedText(text: string): string {
  return text.includes("—") ? text.split("—").map((part) => part.trim()).join(", ") : text;
}

function displayName(name: string): string {
  if (name !== name.toUpperCase()) return name;
  return name.replace(/\p{Lu}+/gu, (word) => word[0] + word.slice(1).toLowerCase());
}

type CopiedFields = Pick<Pack, "name" | "contact" | "roles" | "sideProjects" | "education" | "certifications">;

/** The checker and both documents must see the same selected and formatted pack fields. */
export function copiedFields(pack: Pack, plan: Plan, kind: RoleKind): CopiedFields {
  const shows = (section: CvSectionId): boolean => kind.sectionOrder.includes(section) && !kind.omitSections.includes(section);
  // A configured label names a link by its exact label or by the site its target goes to. A pack's
  // label is often the address itself, but it is read as one only when the link has no target: a
  // label that names one site over a target on another must not pass for the site it names.
  const labels = kind.contactLinkLabels?.map((label) => label.trim().toLowerCase());
  const namesOf = (link: { label: string; url: string }): string[] => [link.label.trim().toLowerCase(), siteName(link.url.trim() === "" ? link.label : link.url)];
  const links = pack.contact.links
    .filter((link) => !labels || namesOf(link).some((name) => name !== "" && labels.includes(name)))
    .map((link) => ({ label: copiedText(link.label), url: webUrl(link.url) }));
  const planned = new Map(plan.roles.map((role) => [role.roleId, role.treatment]));
  const roles = pack.roles
    .filter((role) => shows("experience") && planned.get(role.id) !== "omit")
    .map((role) => ({ ...role, title: copiedText(role.title), years: copiedText(role.years) }));
  const sideProjects = shows("projects") ? pack.sideProjects.map((project) => ({
    ...project,
    name: copiedText(project.name),
    linkLabel: project.linkLabel && copiedText(project.linkLabel),
    linkUrl: project.linkUrl && webUrl(project.linkUrl),
  })) : [];
  const lines = (section: "education" | "certifications") =>
    shows(section) ? pack[section].map(({ id, text }) => ({ id, text: copiedText(text) })) : [];
  return {
    name: displayName(copiedText(pack.name)),
    contact: { ...pack.contact, location: copiedText(pack.contact.location), phone: copiedText(pack.contact.phone), links },
    roles,
    sideProjects,
    education: lines("education"),
    certifications: lines("certifications"),
  };
}

function texts(lines: DraftLine[] | undefined): string[] {
  return (lines ?? []).map((line) => foldWhiteSpace(line.text)).filter((text) => text !== "");
}

function printableRole(role: PackRole, draft: DraftRole): PrintableRole {
  const blurb = draft.blurb ? foldWhiteSpace(draft.blurb.text) : "";
  return {
    title: role.title,
    years: role.years,
    ...(blurb ? { blurb } : {}),
    projects: (draft.projects ?? []).map((project) => {
      const tech = project.tech ? foldWhiteSpace(project.tech.text) : "";
      return { heading: foldWhiteSpace(project.heading.text), ...(tech ? { tech } : {}), bullets: texts(project.bullets) };
    }),
    bullets: texts(draft.bullets),
  };
}

type CopiedSideProject = CopiedFields["sideProjects"][number];

/** What of a draft prints. `roles` is in print order: the first experience section, then the additional one. */
interface PrintSelection {
  /** `drafted.projects` holds only the projects the role has. */
  roles: { source: PackRole; drafted: DraftRole; additional: boolean }[];
  sideProjects: { source: CopiedSideProject; drafted: DraftSideProject }[];
}

/**
 * The one place that decides which drafted roles and projects print, and in
 * what order. Roles follow the master CV's order, once each, unless the plan
 * leaves them out; a role, project or side project the pack does not have is
 * never printed. Inside a role, projects follow the plan's `subroleIds`
 * ("best first"), not the order the writer returned them in; one the plan
 * does not list comes after, in the writer's order. Bullet lists are the
 * draft's own arrays.
 */
function selectPrinted(draft: Draft, plan: Plan, fields: CopiedFields, roleKind: RoleKind): PrintSelection {
  const split = roleKind.additionalExperienceHeading !== undefined;
  const secondSection = new Set(plan.roles.filter((role) => role.additional).map((role) => role.roleId));
  const roles: PrintSelection["roles"] = [];
  for (const source of fields.roles) {
    const found = draft.cv.roles.find((candidate) => candidate.roleId === source.id);
    if (!found) continue;
    const subroleIds = new Set(source.subroles.map((subrole) => subrole.id));
    const bestFirst = plan.roles.find((role) => role.roleId === source.id)?.subroleIds ?? [];
    const rank = (subroleId: string): number => (bestFirst.includes(subroleId) ? bestFirst.indexOf(subroleId) : bestFirst.length);
    // `sort` is stable, so projects of one rank keep the writer's order.
    const projects = found.projects?.filter((project) => subroleIds.has(project.subroleId)).sort((a, b) => rank(a.subroleId) - rank(b.subroleId));
    const drafted: DraftRole = projects ? { ...found, projects } : found;
    roles.push({ source, drafted, additional: split && secondSection.has(source.id) });
  }
  const sideProjects = fields.sideProjects.flatMap((source) => {
    const drafted = draft.cv.sideProjects.find((candidate) => candidate.projectId === source.id);
    return drafted ? [{ source, drafted }] : [];
  });
  return { roles: [...roles.filter((entry) => !entry.additional), ...roles.filter((entry) => entry.additional)], sideProjects };
}

/**
 * The draft cut down to what prints, in print order: what the reviewer and
 * the verifier are shown and what the layout step may cut. A section the role
 * kind does not print is empty here. Bullet lists are shared with `draft`, so
 * removing a bullet through this view removes it from the draft.
 */
export function printedDraft(draft: Draft, plan: Plan, pack: Pack, roleKind: RoleKind): Draft {
  const omitted = new Set(roleKind.omitSections);
  const shows = (section: CvSectionId): boolean => roleKind.sectionOrder.includes(section) && !omitted.has(section);
  const selection = selectPrinted(draft, plan, copiedFields(pack, plan, roleKind), roleKind);
  return {
    ...draft,
    cv: {
      ...draft.cv,
      summary: omitted.has("summary") ? { text: "", factIds: [] } : draft.cv.summary,
      roles: selection.roles.map((entry) => entry.drafted),
      sideProjects: selection.sideProjects.map((entry) => entry.drafted),
      skills: shows("skills") ? draft.cv.skills : [],
    },
  };
}

export function assembleDocuments(draft: Draft, plan: Plan, pack: Pack, roleKind: RoleKind): AssembledDocuments {
  const omitted = new Set(roleKind.omitSections);
  const fields = copiedFields(pack, plan, roleKind);
  const { name, contact } = fields;
  const { links } = contact;
  const contactLine = [contact.location, contact.phone, contact.email].filter((part) => part !== "").join(CONTACT_SEPARATOR);
  const summary = omitted.has("summary") ? "" : foldWhiteSpace(draft.cv.summary.text);

  const selection = selectPrinted(draft, plan, fields, roleKind);
  const printedRoles = (additional: boolean): PrintableRole[] =>
    selection.roles.filter((entry) => entry.additional === additional).map((entry) => printableRole(entry.source, entry.drafted));
  const primary = printedRoles(false);
  const additional = printedRoles(true);

  const projects = selection.sideProjects.map(({ source, drafted }) => ({
    name: source.name,
    ...(source.linkLabel ? { linkLabel: source.linkLabel } : {}),
    ...(source.linkUrl ? { linkUrl: source.linkUrl } : {}),
    bullets: texts(drafted.bullets),
  }));
  const groups = draft.cv.skills
    .map((group) => ({ category: foldWhiteSpace(group.category), items: group.items.map(foldWhiteSpace).filter((item) => item !== "") }))
    .filter((group) => group.items.length > 0);
  const education = fields.education.filter((entry) => draft.cv.educationIds.includes(entry.id)).map((entry) => entry.text);
  const certifications = fields.certifications.filter((entry) => draft.cv.certificationIds.includes(entry.id)).map((entry) => entry.text);

  const sections: PrintableSection[] = [];
  const printed = new Set<string>();
  for (const id of roleKind.sectionOrder) {
    if (omitted.has(id) || printed.has(id)) continue;
    printed.add(id);
    if (id === "experience") {
      const heading = roleKind.experienceHeading;
      if (primary.length) sections.push({ kind: "experience", ...(heading ? { heading } : {}), roles: primary });
      if (additional.length) sections.push({ kind: "experience", heading: roleKind.additionalExperienceHeading, roles: additional });
    } else if (id === "projects" && projects.length) {
      sections.push({ kind: "projects", projects });
    } else if (id === "skills" && groups.length) {
      sections.push({ kind: "skills", groups });
    } else if (id === "education" && education.length) {
      sections.push({ kind: "education", lines: education });
    } else if (id === "certifications" && certifications.length) {
      sections.push({ kind: "certifications", lines: certifications });
    }
  }

  const headline = foldWhiteSpace(draft.cv.headline);
  const cv: PrintableCv = { name, headline, contactLine, links, summary, sections };

  const shows = (id: string): boolean => printed.has(id);
  const curatedJson: CuratedCv = {
    name,
    contact,
    headline,
    summary: summary ? [summary] : [],
    skills: shows("skills") ? groups.map((group) => ({ category: group.category, items: group.items.join(SKILL_SEPARATOR) })) : [],
    experience: shows("experience")
      ? [...primary, ...additional].map((role) => ({
          title: role.title,
          dates: role.years,
          ...(role.blurb ? { blurb: role.blurb } : {}),
          ...(role.bullets.length ? { bullets: role.bullets } : {}),
          ...(role.projects.length ? { subroles: role.projects } : {}),
        }))
      : [],
    ...(shows("projects") && projects.length ? { projects } : {}),
    education: shows("education") ? education : [],
    ...(shows("certifications") && certifications.length ? { certifications } : {}),
  };

  if (!draft.letter) return { cv, curatedJson };
  const greeting = foldWhiteSpace(draft.letter.greeting);
  const closing = foldWhiteSpace(draft.letter.closing);
  const paragraphs = texts(draft.letter.paragraphs);
  const letter: PrintableLetter = { name, contactLine, links, greeting, paragraphs, closing, signature: name };
  return { cv, letter, letterText: [greeting, ...paragraphs, `${closing}\n${name}`].join("\n\n"), curatedJson };
}

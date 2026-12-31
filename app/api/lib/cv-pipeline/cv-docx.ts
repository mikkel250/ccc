/**
 * PrintableCv -> .docx: US Letter, single column, Times New Roman, real Word
 * bullets; no tables, boxes, images, headers or footers. Layout defaults are
 * measured from the operator's reference CV; each one has an env override.
 * Sizes are half-points; spacing, indents and page values are twips.
 */
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  LevelFormat,
  Packer,
  Paragraph,
  Tab,
  TabStopType,
  TextRun,
  type IParagraphOptions,
} from "docx";
import { getEnvNumber, getEnvString } from "../../../../lib/env";
import { normalizeAllowedDocxHyperlinkUri } from "../json-docx-builder";
import {
  toPrintableText,
  type PrintableCv,
  type PrintableLink,
  type PrintableProject,
  type PrintableRole,
  type PrintableSection,
  type PrintableSideProject,
} from "./printable";

/** 10.5 pt: the smallest text either document prints, whatever the env says. */
const MIN_TEXT_SIZE = 21;
const BULLET_LIST = "cv-bullets";
/** `2023`, `2023 – 2025` or `2025 – Present`, with a hyphen or en dash. */
const YEARS = /^\d{4}(\s?[-–]\s?(\d{4}|Present))?$/;
const SEPARATOR = "  |  ";

const SECTION_TITLES: Record<PrintableSection["kind"], string> = {
  experience: "Experience",
  projects: "Projects",
  skills: "Skills",
  education: "Education",
  certifications: "Certifications",
};

const reportedSizes = new Set<string>();

/** A text size in half-points from env, held inside [min, max]. A value outside is reported once. */
export function getEnvTextSize(
  key: string,
  defaultValue: number,
  min = MIN_TEXT_SIZE,
  max = Number.POSITIVE_INFINITY
): number {
  const asked = getEnvNumber(key, defaultValue);
  const size = Math.min(max, Math.max(min, asked));
  if (size !== asked && !reportedSizes.has(`${key}=${asked}`)) {
    reportedSizes.add(`${key}=${asked}`);
    console.warn(`${key}=${asked} is outside the allowed text size; using ${size}`);
  }
  return size;
}

/** Page, type and header values shared by the CV and the cover letter. */
export function getCvDocxLayout() {
  const pageWidth = getEnvNumber("CV_DOCX_PAGE_WIDTH", 12240);
  const marginLeft = getEnvNumber("CV_DOCX_MARGIN_LEFT", 1080);
  const marginRight = getEnvNumber("CV_DOCX_MARGIN_RIGHT", 1080);
  return {
    font: getEnvString("CV_DOCX_FONT", "Times New Roman")!,
    accentColor: getEnvString("CV_DOCX_ACCENT_COLOR", "1F3864")!,
    roleColor: getEnvString("CV_DOCX_ROLE_COLOR", "000000")!,
    pageWidth,
    pageHeight: getEnvNumber("CV_DOCX_PAGE_HEIGHT", 15840),
    marginTop: getEnvNumber("CV_DOCX_MARGIN_TOP", 1080),
    marginBottom: getEnvNumber("CV_DOCX_MARGIN_BOTTOM", 1080),
    marginLeft,
    marginRight,
    /** Right tab stop on the role line: the full text width. */
    textWidth: pageWidth - marginLeft - marginRight,
    bodySize: getEnvTextSize("CV_DOCX_BODY_SIZE", 22),
    nameSize: getEnvTextSize("CV_DOCX_NAME_SIZE", 40),
    nameAfter: getEnvNumber("CV_DOCX_NAME_AFTER", 20),
    headlineSize: getEnvTextSize("CV_DOCX_HEADLINE_SIZE", 25),
    headlineAfter: getEnvNumber("CV_DOCX_HEADLINE_AFTER", 40),
    contactSize: getEnvTextSize("CV_DOCX_CONTACT_SIZE", 21),
    contactAfter: getEnvNumber("CV_DOCX_CONTACT_AFTER", 20),
    linksAfter: getEnvNumber("CV_DOCX_LINKS_AFTER", 473),
    summaryAfter: getEnvNumber("CV_DOCX_SUMMARY_AFTER", 60),
    headingSize: getEnvTextSize("CV_DOCX_HEADING_SIZE", 25),
    headingBefore: getEnvNumber("CV_DOCX_HEADING_BEFORE", 150),
    headingAfter: getEnvNumber("CV_DOCX_HEADING_AFTER", 70),
    /** Eighths of a point. */
    headingRuleSize: getEnvNumber("CV_DOCX_HEADING_RULE_SIZE", 8),
    headingRuleSpace: getEnvNumber("CV_DOCX_HEADING_RULE_SPACE", 1),
    roleSize: getEnvTextSize("CV_DOCX_ROLE_SIZE", 23),
    roleBefore: getEnvNumber("CV_DOCX_ROLE_BEFORE", 150),
    roleAfter: getEnvNumber("CV_DOCX_ROLE_AFTER", 20),
    blurbAfter: getEnvNumber("CV_DOCX_BLURB_AFTER", 30),
    firstProjectBefore: getEnvNumber("CV_DOCX_FIRST_PROJECT_BEFORE", 40),
    projectBefore: getEnvNumber("CV_DOCX_PROJECT_BEFORE", 110),
    projectAfter: getEnvNumber("CV_DOCX_PROJECT_AFTER", 20),
    bulletAfter: getEnvNumber("CV_DOCX_BULLET_AFTER", 66),
    bulletIndent: getEnvNumber("CV_DOCX_BULLET_INDENT", 300),
    bulletHanging: getEnvNumber("CV_DOCX_BULLET_HANGING", 200),
    skillAfter: getEnvNumber("CV_DOCX_SKILL_AFTER", 60),
  };
}

export type CvDocxLayout = ReturnType<typeof getCvDocxLayout>;

function hyperlinkOrText(
  label: string,
  url: string,
  layout: CvDocxLayout,
  size: number
): TextRun | ExternalHyperlink {
  const link = normalizeAllowedDocxHyperlinkUri(url);
  if (!link) return new TextRun({ text: label, size });
  return new ExternalHyperlink({
    link,
    children: [new TextRun({ text: label, style: "Hyperlink", color: layout.accentColor, size })],
  });
}

function contactRuns(line: string, layout: CvDocxLayout): (TextRun | ExternalHyperlink)[] {
  const size = layout.contactSize;
  return line
    .split(/(\s*\|\s*)/)
    .filter(Boolean)
    .map((piece) =>
      /^[^\s@|]+@[^\s@|]+\.[^\s@|]+$/.test(piece)
        ? hyperlinkOrText(piece, `mailto:${piece}`, layout, size)
        : new TextRun({ text: piece, size })
    );
}

/**
 * Name, optional headline, contact line and links line, centred. `spaceBelow` is
 * the gap under the last header line.
 */
export function headerParagraphs(
  doc: { name: string; headline?: string; contactLine: string; links: PrintableLink[] },
  layout: CvDocxLayout,
  spaceBelow: number
): Paragraph[] {
  const centered = (options: IParagraphOptions) =>
    new Paragraph({ alignment: AlignmentType.CENTER, ...options });
  const paragraphs = [centered({ heading: HeadingLevel.TITLE, text: doc.name })];
  if (doc.headline) {
    paragraphs.push(
      centered({
        spacing: { after: layout.headlineAfter },
        children: [
          new TextRun({ text: doc.headline, size: layout.headlineSize, color: layout.accentColor }),
        ],
      })
    );
  }
  const hasLinks = doc.links.length > 0;
  paragraphs.push(
    centered({
      spacing: { after: hasLinks ? layout.contactAfter : spaceBelow },
      children: contactRuns(doc.contactLine, layout),
    })
  );
  if (hasLinks) {
    paragraphs.push(
      centered({
        spacing: { after: spaceBelow },
        children: doc.links.flatMap((link, i) => [
          ...(i > 0 ? [new TextRun({ text: SEPARATOR, size: layout.contactSize })] : []),
          hyperlinkOrText(link.label, link.url, layout, layout.contactSize),
        ]),
      })
    );
  }
  return paragraphs;
}

/** US-Letter single-section document with the shared styles and bullet numbering. */
export async function packLetterSizeDocx(
  children: Paragraph[],
  layout: CvDocxLayout,
  bodySize: number
): Promise<Buffer> {
  const font = { ascii: layout.font, hAnsi: layout.font, eastAsia: layout.font, cs: layout.font };
  const doc = new Document({
    styles: {
      default: {
        document: { run: { font, size: bodySize } },
        title: {
          run: { font, size: layout.nameSize, bold: true, color: layout.accentColor },
          // Without an explicit 0, LibreOffice adds its built-in Title space above the name.
          paragraph: { keepNext: true, spacing: { before: 0, after: layout.nameAfter } },
        },
        heading1: {
          run: { font, size: layout.headingSize, bold: true, color: layout.accentColor },
          paragraph: {
            keepNext: true,
            spacing: { before: layout.headingBefore, after: layout.headingAfter },
          },
        },
        heading2: {
          run: { font, size: layout.roleSize, bold: true, color: layout.roleColor },
          paragraph: {
            keepNext: true,
            spacing: { before: layout.roleBefore, after: layout.roleAfter },
          },
        },
      },
    },
    numbering: {
      config: [
        {
          reference: BULLET_LIST,
          levels: [
            {
              level: 0,
              format: LevelFormat.BULLET,
              text: "•",
              alignment: AlignmentType.LEFT,
              style: {
                paragraph: {
                  indent: { left: layout.bulletIndent, hanging: layout.bulletHanging },
                },
              },
            },
          ],
        },
      ],
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: layout.pageWidth, height: layout.pageHeight },
            margin: {
              top: layout.marginTop,
              bottom: layout.marginBottom,
              left: layout.marginLeft,
              right: layout.marginRight,
            },
          },
        },
        children,
      },
    ],
  });
  return Buffer.from(await Packer.toBuffer(doc));
}

function sectionHeading(text: string, layout: CvDocxLayout): Paragraph {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    border: {
      bottom: {
        style: BorderStyle.SINGLE,
        size: layout.headingRuleSize,
        space: layout.headingRuleSpace,
        color: layout.accentColor,
      },
    },
    text,
  });
}

/** The first bullet stays with the second so a heading is never followed by one stray bullet. */
function bulletParagraphs(bullets: string[], layout: CvDocxLayout): Paragraph[] {
  return bullets.map(
    (text, i) =>
      new Paragraph({
        numbering: { reference: BULLET_LIST, level: 0 },
        keepLines: true,
        keepNext: i === 0 && bullets.length > 1,
        spacing: { after: layout.bulletAfter },
        children: [new TextRun(text)],
      })
  );
}

function italicLine(text: string, layout: CvDocxLayout): Paragraph {
  return new Paragraph({
    keepNext: true,
    spacing: { after: layout.blurbAfter },
    children: [new TextRun({ text, italics: true })],
  });
}

/** Bold up to the first match of `split`, regular after it. */
function boldLead(text: string, split: string): { lead: string; rest: string } {
  const at = text.indexOf(split);
  return at > 0 ? { lead: text.slice(0, at), rest: text.slice(at) } : { lead: text, rest: "" };
}

function roleLine(role: PrintableRole, layout: CvDocxLayout): Paragraph {
  const { lead, rest } = boldLead(role.title, ", ");
  if (!YEARS.test(role.years)) throw new Error("Could not build .docx: years are not in a printable form");
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    tabStops: [{ type: TabStopType.RIGHT, position: layout.textWidth }],
    children: [
      new TextRun(lead),
      ...(rest ? [new TextRun({ text: rest, bold: false })] : []),
      new TextRun({ bold: false, children: [new Tab()] }),
      // Text of its own: docx reads a bare child string such as "CURRENT" as a field.
      new TextRun({ bold: false, text: role.years }),
    ],
  });
}

function projectHeading(
  children: (TextRun | ExternalHyperlink)[],
  first: boolean,
  layout: CvDocxLayout
): Paragraph {
  return new Paragraph({
    keepNext: true,
    spacing: {
      before: first ? layout.firstProjectBefore : layout.projectBefore,
      after: layout.projectAfter,
    },
    children,
  });
}

function namedProject(
  project: PrintableProject,
  first: boolean,
  layout: CvDocxLayout
): Paragraph[] {
  const { lead, rest } = boldLead(project.heading, " (");
  const runs = [new TextRun({ text: lead, bold: true }), ...(rest ? [new TextRun(rest)] : [])];
  return [
    projectHeading(runs, first, layout),
    ...(project.tech ? [italicLine(project.tech, layout)] : []),
    ...bulletParagraphs(project.bullets, layout),
  ];
}

function sideProject(
  project: PrintableSideProject,
  first: boolean,
  layout: CvDocxLayout
): Paragraph[] {
  const runs: (TextRun | ExternalHyperlink)[] = [new TextRun({ text: project.name, bold: true })];
  if (project.linkLabel && project.linkUrl) {
    runs.push(
      new TextRun(SEPARATOR),
      hyperlinkOrText(project.linkLabel, project.linkUrl, layout, layout.bodySize)
    );
  }
  return [projectHeading(runs, first, layout), ...bulletParagraphs(project.bullets, layout)];
}

function sectionBody(section: PrintableSection, layout: CvDocxLayout): Paragraph[] {
  const spaced = (children: TextRun[]) =>
    new Paragraph({ spacing: { after: layout.skillAfter }, children });
  switch (section.kind) {
    case "experience":
      return section.roles.flatMap((role) => [
        roleLine(role, layout),
        ...(role.blurb ? [italicLine(role.blurb, layout)] : []),
        ...bulletParagraphs(role.bullets, layout),
        ...role.projects.flatMap((project, i) => namedProject(project, i === 0, layout)),
      ]);
    case "projects":
      return section.projects.flatMap((project, i) => sideProject(project, i === 0, layout));
    case "skills":
      return section.groups.map((group) =>
        spaced([
          new TextRun({ text: `${group.category}: `, bold: true }),
          new TextRun(group.items.join(", ")),
        ])
      );
    case "education":
      return section.lines.length
        ? [new Paragraph({ children: [new TextRun(section.lines.join(SEPARATOR))] })]
        : [];
    case "certifications":
      return section.lines.map((line) => spaced([new TextRun(line)]));
  }
}

export async function buildCvDocx(doc: PrintableCv): Promise<Buffer> {
  const layout = getCvDocxLayout();
  const cv = toPrintableText(doc);
  const children = headerParagraphs(cv, layout, layout.linksAfter);
  if (cv.summary) {
    children.push(
      new Paragraph({
        spacing: { after: layout.summaryAfter },
        children: [new TextRun(cv.summary)],
      })
    );
  }
  for (const section of cv.sections) {
    const body = sectionBody(section, layout);
    const title = (section.kind === "experience" && section.heading) || SECTION_TITLES[section.kind];
    if (body.length) children.push(sectionHeading(title, layout), ...body);
  }
  return packLetterSizeDocx(children, layout, layout.bodySize);
}

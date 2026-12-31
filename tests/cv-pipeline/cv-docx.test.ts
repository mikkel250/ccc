import { describe, it } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { buildCvDocx } from "../../app/api/lib/cv-pipeline/cv-docx";
import { docxToText } from "../../app/api/lib/cv-pipeline/docx-text";
import type { PrintableCv } from "../../app/api/lib/cv-pipeline/printable";

const CV: PrintableCv = {
  name: "Robin Example",
  headline: "Head Gardener",
  contactLine: "Springfield, ST  |  (555) 555-0100  |  robin@example.com",
  links: [
    { label: "example.com/robin", url: "https://example.com/robin" },
    { label: "notes.example.org", url: "http://notes.example.org/robin" },
  ],
  summary: "Keeps public gardens healthy through dry summers.",
  sections: [
    {
      kind: "experience",
      roles: [
        {
          title: "Head Gardener, Parkside Trust, Springfield",
          years: "2021 – Present",
          blurb: "A small charity that runs three walled gardens.",
          bullets: ["Set the planting plan for each season."],
          projects: [
            {
              heading: "Rain garden (pilot, 2023)",
              tech: "Drip lines, soil sensors",
              bullets: ["Cut mains water use by about a third.", "Trained two volunteers."],
            },
          ],
        },
      ],
    },
    {
      kind: "projects",
      projects: [
        {
          name: "Seed Library",
          linkLabel: "seeds.example.com",
          linkUrl: "https://seeds.example.com",
          bullets: ["Catalogued donated seed."],
        },
      ],
    },
    { kind: "skills", groups: [{ category: "Planting", items: ["grafting", "pruning"] }] },
    { kind: "education", lines: ["Diploma in Horticulture", "Arborist short course"] },
    { kind: "certifications", lines: ["First aid at work"] },
  ],
};

async function part(buf: Buffer, name: string): Promise<string> {
  const file = (await JSZip.loadAsync(buf)).file(name);
  assert.ok(file, `${name} missing`);
  return file.async("string");
}

function paragraphs(xml: string): string[] {
  return xml.match(/<w:p>.*?<\/w:p>|<w:p [^>]*[^/]>.*?<\/w:p>/g) ?? [];
}

function paragraphWith(xml: string, text: string): string {
  const found = paragraphs(xml).find((p) => p.includes(text));
  assert.ok(found, `no paragraph containing ${text}`);
  return found;
}

describe("buildCvDocx", () => {
  it("prints the CV in order with section headings", async () => {
    const lines = (await docxToText(await buildCvDocx(CV))).split("\n");
    assert.deepEqual(lines, [
      "Robin Example",
      "Head Gardener",
      "Springfield, ST  |  (555) 555-0100  |  robin@example.com",
      "example.com/robin  |  notes.example.org",
      "Keeps public gardens healthy through dry summers.",
      "Experience",
      "Head Gardener, Parkside Trust, Springfield\t2021 – Present",
      "A small charity that runs three walled gardens.",
      "• Set the planting plan for each season.",
      "Rain garden (pilot, 2023)",
      "Drip lines, soil sensors",
      "• Cut mains water use by about a third.",
      "• Trained two volunteers.",
      "Projects",
      "Seed Library  |  seeds.example.com",
      "• Catalogued donated seed.",
      "Skills",
      "Planting: grafting, pruning",
      "Education",
      "Diploma in Horticulture  |  Arborist short course",
      "Certifications",
      "First aid at work",
    ]);
  });

  describe("experience heading", () => {
    const role = (title: string) => ({ title, years: "2020", projects: [], bullets: ["Pruned."] });
    const headingStyle = (xml: string, text: string) => /<w:pPr>.*?<\/w:pPr>/.exec(paragraphWith(xml, `>${text}</w:t>`))?.[0];

    it("prints Experience when the section names no heading", async () => {
      const sections: PrintableCv["sections"] = [{ kind: "experience", roles: [role("Gardener, Parkside")] }];
      const lines = (await docxToText(await buildCvDocx({ ...CV, sections }))).split("\n");
      assert.deepEqual(lines.slice(5), ["Experience", "Gardener, Parkside\t2020", "• Pruned."]);
    });

    it("prints the section's own heading, styled like every other section heading", async () => {
      const sections: PrintableCv["sections"] = [
        { kind: "experience", heading: "Relevant Experience", roles: [role("Gardener, Parkside")] },
        { kind: "skills", groups: [{ category: "Planting", items: ["grafting"] }] },
      ];
      const buf = await buildCvDocx({ ...CV, sections });
      assert.deepEqual((await docxToText(buf)).split("\n").slice(5), [
        "Relevant Experience",
        "Gardener, Parkside\t2020",
        "• Pruned.",
        "Skills",
        "Planting: grafting",
      ]);
      const xml = await part(buf, "word/document.xml");
      assert.match(headingStyle(xml, "Skills") ?? "", /<w:pStyle w:val="Heading1"\/>/);
      assert.equal(headingStyle(xml, "Relevant Experience"), headingStyle(xml, "Skills"));
    });

    it("prints two experience sections in order, each under its own heading", async () => {
      const sections: PrintableCv["sections"] = [
        { kind: "experience", heading: "Relevant Experience", roles: [role("Gardener, Parkside"), role("Arborist, Hillside")] },
        { kind: "experience", heading: "Additional Experience", roles: [role("Florist, Riverside")] },
        { kind: "experience", roles: [role("Courier, Lakeside")] },
      ];
      assert.deepEqual((await docxToText(await buildCvDocx({ ...CV, sections }))).split("\n").slice(5), [
        "Relevant Experience",
        "Gardener, Parkside\t2020",
        "• Pruned.",
        "Arborist, Hillside\t2020",
        "• Pruned.",
        "Additional Experience",
        "Florist, Riverside\t2020",
        "• Pruned.",
        "Experience",
        "Courier, Lakeside\t2020",
        "• Pruned.",
      ]);
    });

    it("passes the heading through the printable guard", async () => {
      for (const heading of ["## Experience", "Experience [e1]", "- Experience"]) {
        await assert.rejects(
          buildCvDocx({ ...CV, sections: [{ kind: "experience", heading, roles: [role("Gardener, Parkside")] }] }),
          { message: "Could not build .docx: unprintable text at sections[0].heading" }
        );
      }
    });
  });

  it("uses US Letter, Times New Roman and body text of at least 10.5 pt, with no tables or boxes", async () => {
    const buf = await buildCvDocx(CV);
    const xml = await part(buf, "word/document.xml");
    const styles = await part(buf, "word/styles.xml");
    assert.match(xml, /<w:pgSz w:w="12240" w:h="15840"/);
    assert.match(xml, /<w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080"/);
    assert.doesNotMatch(xml, /<w:tbl>|<w:txbxContent|<w:drawing|<w:headerReference|<w:footerReference|<w:cols [^>]*w:num="[2-9]/);
    assert.match(styles, /<w:rPrDefault>.*?w:ascii="Times New Roman".*?<w:sz w:val="22"\/>/);
    const fonts = [...`${xml}${styles}`.matchAll(/w:(?:ascii|hAnsi)="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(fonts)], ["Times New Roman"]);
    const sizes = [...xml.matchAll(/<w:sz w:val="(\d+)"/g)].map((m) => Number(m[1]));
    assert.ok(sizes.every((size) => size >= 21), `sizes ${sizes.join(",")}`);
  });

  it("zeroes the space above the name, which LibreOffice would otherwise add", async () => {
    const styles = await part(await buildCvDocx(CV), "word/styles.xml");
    assert.match(styles, /w:styleId="Title">(?:(?!<\/w:style>).)*w:before="0"/);
  });

  it("right-aligns years with a right tab stop and bolds only the job title", async () => {
    const xml = await part(await buildCvDocx(CV), "word/document.xml");
    const role = paragraphWith(xml, "2021 – Present");
    assert.match(role, /<w:tab w:val="right" w:pos="10080"\/>/);
    // The role style is bold; every run after the job title switches bold off.
    const runs = role.match(/<w:r>.*?<\/w:r>/g) ?? [];
    const bold = runs.filter((run) => !run.includes('<w:b w:val="false"/>'));
    assert.equal(bold.length, 1);
    assert.match(bold[0], />Head Gardener<\/w:t>/);
    assert.equal(runs.length, 4);
  });

  it("uses real Word bullets with the measured indent", async () => {
    const buf = await buildCvDocx(CV);
    const xml = await part(buf, "word/document.xml");
    assert.match(paragraphWith(xml, "Trained two volunteers."), /<w:numPr>/);
    assert.doesNotMatch(xml, /•/);
    const numbering = await part(buf, "word/numbering.xml");
    assert.match(numbering, /<w:lvlText w:val="•"\/>.*?<w:ind w:left="300" w:hanging="200"\/>/);
  });

  it("hyperlinks only allowlisted links and the email address", async () => {
    const rels = await part(await buildCvDocx(CV), "word/_rels/document.xml.rels");
    const targets = [...rels.matchAll(/Target="((?:https?|mailto|javascript):[^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(targets.sort(), [
      "http://notes.example.org/robin",
      "https://example.com/robin",
      "https://seeds.example.com",
      "mailto:robin@example.com",
    ]);
  });

  it("reads layout values from env and keeps body text at 10.5 pt or larger", async () => {
    process.env.CV_DOCX_MARGIN_LEFT = "900";
    process.env.CV_DOCX_BODY_SIZE = "16";
    try {
      const buf = await buildCvDocx(CV);
      const xml = await part(buf, "word/document.xml");
      assert.match(xml, /w:left="900"/);
      assert.match(xml, /<w:tab w:val="right" w:pos="10260"\/>/);
      assert.match(await part(buf, "word/styles.xml"), /<w:rPrDefault>.*?<w:sz w:val="21"\/>/);
    } finally {
      delete process.env.CV_DOCX_MARGIN_LEFT;
      delete process.env.CV_DOCX_BODY_SIZE;
    }
  });

  it("refuses citation, placeholder and Markdown artifacts and control characters", async () => {
    const role = { title: "Gardener, Parkside", years: "2020", projects: [] };
    for (const [doc, path] of [
      [{ ...CV, summary: "Built **tools** [e1.b4]" }, "summary"],
      [{ ...CV, headline: "Gardener at [Company]" }, "headline"],
      [{ ...CV, summary: "dry\u0007 summers" }, "summary"],
      [
        { ...CV, sections: [{ kind: "experience", roles: [{ ...role, bullets: ["Pruned. [sk3]"] }] }] },
        "sections[0].roles[0].bullets[0]",
      ],
    ] as [PrintableCv, string][]) {
      await assert.rejects(buildCvDocx(doc), { message: `Could not build .docx: unprintable text at ${path}` });
    }
  });

  it("refuses a link target that is not an http or https URL", async () => {
    const [first] = CV.links;
    for (const url of ["javascript:alert(1)", "example.com/robin", "https://example.com/ robin"]) {
      await assert.rejects(buildCvDocx({ ...CV, links: [first, { label: "bad link", url }] }), {
        message: "Could not build .docx: unprintable text at links[1].url",
      });
      const projects = [{ name: "Seed Library", linkLabel: "seeds", linkUrl: url, bullets: [] }];
      await assert.rejects(buildCvDocx({ ...CV, sections: [{ kind: "projects", projects }] }), {
        message: "Could not build .docx: unprintable text at sections[0].projects[0].linkUrl",
      });
    }
  });

  it("refuses Markdown list, quote and heading marks at the start of a line", async () => {
    const role = { title: "Gardener, Parkside", years: "2020", projects: [] };
    for (const bullet of ["* Built tools", "- Built tools", "> Built tools", "# Built tools", "1. Built tools"]) {
      await assert.rejects(
        buildCvDocx({ ...CV, sections: [{ kind: "experience", roles: [{ ...role, bullets: ["Pruned.", bullet] }] }] }),
        { message: "Could not build .docx: unprintable text at sections[0].roles[0].bullets[1]" }
      );
    }
  });

  it("prints the years as literal text", async () => {
    for (const years of ["2023", "2023 – 2025", "2023 - 2025", "2025 – Present", "2025-Present"]) {
      const role = { title: "Gardener, Parkside", years, projects: [], bullets: ["Pruned."] };
      const xml = await part(await buildCvDocx({ ...CV, sections: [{ kind: "experience", roles: [role] }] }), "word/document.xml");
      assert.ok(xml.includes(`>${years}</w:t>`), years);
    }
  });

  it("refuses years that are not years, so none can become a Word field", async () => {
    for (const years of ["CURRENT", "TOTAL_PAGES", "TOTAL_PAGES_IN_SECTION", "SECTION", "Sep 2023 - May 2025", "2023 – CURRENT", ""]) {
      const role = { title: "Gardener, Parkside", years, projects: [], bullets: ["Pruned."] };
      await assert.rejects(
        buildCvDocx({ ...CV, sections: [{ kind: "experience", roles: [role] }] }),
        { message: "Could not build .docx: years are not in a printable form" },
        years
      );
    }
  });

  it("holds every visible text size at 10.5 pt or larger, reporting each bad variable once", async (t) => {
    const keys = ["BODY", "NAME", "HEADLINE", "CONTACT", "HEADING", "ROLE"].map((name) => `CV_DOCX_${name}_SIZE`);
    const warn = t.mock.method(console, "warn", () => {});
    for (const key of keys) process.env[key] = "2";
    try {
      await buildCvDocx(CV);
      const buf = await buildCvDocx(CV);
      const runs = [...(await part(buf, "word/document.xml")).matchAll(/<w:sz w:val="(\d+)"/g)].map((m) => Number(m[1]));
      assert.ok(runs.length > 0);
      assert.deepEqual(runs.filter((size) => size < 21), []);
      const styles = await part(buf, "word/styles.xml");
      assert.match(styles, /<w:rPrDefault>(?:(?!<\/w:rPrDefault>).)*<w:sz w:val="21"\/>/);
      // The styles the CV's paragraphs use; the library's unused footnote styles are never printed.
      for (const style of ["Title", "Heading1", "Heading2"]) {
        const found = new RegExp(`w:styleId="${style}">(?:(?!</w:style>).)*?<w:sz w:val="(\\d+)"`).exec(styles);
        assert.equal(found?.[1], "21", style);
      }
      const messages = warn.mock.calls.map((call) => String(call.arguments[0]));
      assert.deepEqual(
        keys.map((key) => messages.filter((message) => message.startsWith(`${key}=2 `)).length),
        keys.map(() => 1)
      );
    } finally {
      for (const key of keys) delete process.env[key];
    }
  });
});

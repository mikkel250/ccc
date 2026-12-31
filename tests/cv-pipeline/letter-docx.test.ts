import { describe, it } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { docxToText } from "../../app/api/lib/cv-pipeline/docx-text";
import { buildCvDocx } from "../../app/api/lib/cv-pipeline/cv-docx";
import { buildLetterDocx } from "../../app/api/lib/cv-pipeline/letter-docx";
import type { PrintableLetter } from "../../app/api/lib/cv-pipeline/printable";

const LETTER: PrintableLetter = {
  name: "Robin Example",
  contactLine: "Springfield, ST  |  (555) 555-0100  |  robin@example.com",
  links: [{ label: "example.com/robin", url: "https://example.com/robin" }],
  greeting: "Dear hiring team,",
  paragraphs: ["I look after walled gardens.", "I would like to look after yours."],
  closing: "Kind regards,",
  signature: "Robin Example",
};

async function part(buf: Buffer, name: string): Promise<string> {
  const file = (await JSZip.loadAsync(buf)).file(name);
  assert.ok(file, `${name} missing`);
  return file.async("string");
}

/** Sizes of the name, contact line and links line: the header both documents share. */
async function headerSizes(buf: Buffer): Promise<string[]> {
  const styles = await part(buf, "word/styles.xml");
  const xml = await part(buf, "word/document.xml");
  const paragraphs = xml.match(/<w:p>.*?<\/w:p>/g) ?? [];
  const sizesIn = (text: string) =>
    [...(paragraphs.find((p) => p.includes(text))?.matchAll(/<w:sz w:val="(\d+)"/g) ?? [])].map((m) => m[1]);
  return [
    /w:styleId="Title">(?:(?!<\/w:style>).)*?<w:sz w:val="(\d+)"/.exec(styles)![1],
    ...sizesIn("555-0100"),
    ...sizesIn("example.com/robin</w:t>"),
  ];
}

describe("buildLetterDocx", () => {
  it("prints header, greeting, paragraphs, closing and signature in order", async () => {
    assert.deepEqual((await docxToText(await buildLetterDocx(LETTER))).split("\n"), [
      "Robin Example",
      "Springfield, ST  |  (555) 555-0100  |  robin@example.com",
      "example.com/robin",
      "Dear hiring team,",
      "I look after walled gardens.",
      "I would like to look after yours.",
      "Kind regards,",
      "Robin Example",
    ]);
  });

  it("uses US Letter, Times New Roman and an 11.5 pt body with no tables", async () => {
    const buf = await buildLetterDocx(LETTER);
    const xml = await part(buf, "word/document.xml");
    assert.match(xml, /<w:pgSz w:w="12240" w:h="15840"/);
    assert.doesNotMatch(xml, /<w:tbl>|<w:txbxContent|<w:drawing|<w:headerReference|<w:footerReference/);
    assert.match(xml, /<w:spacing w:after="160" w:line="283" w:lineRule="auto"\/><\/w:pPr><w:r><w:t[^>]*>I look after walled gardens\./);
    assert.match(await part(buf, "word/styles.xml"), /<w:rPrDefault>.*?w:ascii="Times New Roman".*?<w:sz w:val="23"\/>/);
  });

  it("keeps the letter body between 11 and 12 pt whatever the env says", async () => {
    try {
      for (const [value, expected] of [["18", "22"], ["40", "24"]]) {
        process.env.LETTER_DOCX_BODY_SIZE = value;
        const styles = await part(await buildLetterDocx(LETTER), "word/styles.xml");
        assert.match(styles, new RegExp(`<w:rPrDefault>.*?<w:sz w:val="${expected}"/>.*?</w:rPrDefault>`));
      }
    } finally {
      delete process.env.LETTER_DOCX_BODY_SIZE;
    }
  });

  it("refuses citation, placeholder and Markdown artifacts", async () => {
    for (const [doc, path] of [
      [{ ...LETTER, greeting: "Dear [Company]" }, "greeting"],
      [{ ...LETTER, paragraphs: ["I prune.", "Built **tools** [e1.b4]"] }, "paragraphs[1]"],
      [{ ...LETTER, signature: "{{name}}" }, "signature"],
      [{ ...LETTER, paragraphs: ["- I prune."] }, "paragraphs[0]"],
      [{ ...LETTER, closing: "> Kind regards," }, "closing"],
      [{ ...LETTER, links: [{ label: "site", url: "javascript:alert(1)" }] }, "links[0].url"],
    ] as [PrintableLetter, string][]) {
      await assert.rejects(buildLetterDocx(doc), { message: `Could not build .docx: unprintable text at ${path}` });
    }
  });

  it("prints its header at the CV's sizes, whatever size the body is", async () => {
    const cv = { ...LETTER, headline: "", summary: "", sections: [] };
    for (const env of [
      {},
      { CV_DOCX_NAME_SIZE: "2", CV_DOCX_CONTACT_SIZE: "2", LETTER_DOCX_BODY_SIZE: "2" },
      { CV_DOCX_NAME_SIZE: "60", CV_DOCX_CONTACT_SIZE: "28" },
    ] as Record<string, string>[]) {
      Object.assign(process.env, env);
      try {
        const letter = await headerSizes(await buildLetterDocx(LETTER));
        assert.deepEqual(letter, await headerSizes(await buildCvDocx(cv)));
        assert.ok(letter.length >= 3 && letter.every((size) => Number(size) >= 21), letter.join(","));
      } finally {
        for (const key of Object.keys(env)) delete process.env[key];
      }
    }
  });

  it("leaves body runs to the clamped default style and reports a clamped body size", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    process.env.LETTER_DOCX_BODY_SIZE = "3";
    try {
      await buildLetterDocx(LETTER);
      const xml = await part(await buildLetterDocx(LETTER), "word/document.xml");
      for (const text of ["Dear hiring team,", "walled gardens.", "Kind regards,"]) {
        const paragraph = (xml.match(/<w:p>.*?<\/w:p>/g) ?? []).find((p) => p.includes(text));
        assert.ok(paragraph && !paragraph.includes("<w:sz "), text);
      }
      assert.equal(warn.mock.calls.filter((c) => String(c.arguments[0]).startsWith("LETTER_DOCX_BODY_SIZE=3 ")).length, 1);
    } finally {
      delete process.env.LETTER_DOCX_BODY_SIZE;
    }
  });
});

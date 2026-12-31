import { describe, it } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { docxToText } from "../../app/api/lib/cv-pipeline/docx-text";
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

describe("buildLetterDocx", () => {
  it("prints header, greeting, paragraphs, closing and signature in order", async () => {
    assert.deepEqual(docxToText(await buildLetterDocx(LETTER)).split("\n"), [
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
    ] as [PrintableLetter, string][]) {
      await assert.rejects(buildLetterDocx(doc), { message: `Could not build .docx: unprintable text at ${path}` });
    }
  });
});

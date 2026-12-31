/**
 * PrintableLetter -> .docx with the CV's page, fonts and header. Spacing defaults
 * are measured from the operator's reference letter (empty spacer paragraphs
 * there are folded into the neighbouring space-before/after values here).
 */
import { Paragraph, TextRun } from "docx";
import { getEnvNumber } from "../../../../lib/env";
import {
  getCvDocxLayout,
  headerParagraphs,
  packLetterSizeDocx,
  toPrintableText,
} from "./cv-docx";
import type { PrintableLetter } from "./printable";

/** Letter body stays between 11 and 12 pt (half-points). */
const MIN_LETTER_BODY_SIZE = 22;
const MAX_LETTER_BODY_SIZE = 24;

function getLetterDocxLayout() {
  const bodySize = getEnvNumber("LETTER_DOCX_BODY_SIZE", 23);
  return {
    bodySize: Math.min(MAX_LETTER_BODY_SIZE, Math.max(MIN_LETTER_BODY_SIZE, bodySize)),
    /** Line spacing in 240ths of a line. */
    line: getEnvNumber("LETTER_DOCX_LINE", 283),
    paragraphAfter: getEnvNumber("LETTER_DOCX_PARAGRAPH_AFTER", 160),
    linksAfter: getEnvNumber("LETTER_DOCX_LINKS_AFTER", 772),
    greetingAfter: getEnvNumber("LETTER_DOCX_GREETING_AFTER", 472),
    closingBefore: getEnvNumber("LETTER_DOCX_CLOSING_BEFORE", 472),
    closingAfter: getEnvNumber("LETTER_DOCX_CLOSING_AFTER", 50),
  };
}

export async function buildLetterDocx(doc: PrintableLetter): Promise<Buffer> {
  const layout = getCvDocxLayout();
  const letterLayout = getLetterDocxLayout();
  const letter = toPrintableText(doc);
  const body = (text: string, after: number) =>
    new Paragraph({
      spacing: { after, line: letterLayout.line, lineRule: "auto" },
      children: [new TextRun(text)],
    });
  const children = [
    ...headerParagraphs(letter, layout, letterLayout.linksAfter),
    body(letter.greeting, letterLayout.greetingAfter),
    ...letter.paragraphs.map((text) => body(text, letterLayout.paragraphAfter)),
    new Paragraph({
      keepNext: true,
      spacing: { before: letterLayout.closingBefore, after: letterLayout.closingAfter },
      children: [new TextRun(letter.closing)],
    }),
    new Paragraph({ children: [new TextRun(letter.signature)] }),
  ];
  return packLetterSizeDocx(children, layout, letterLayout.bodySize);
}

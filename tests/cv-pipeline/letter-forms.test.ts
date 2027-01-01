import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { closeLetterForms, getLetterForms, type LetterForms } from "../../app/api/lib/cv-pipeline/letter-forms";
import type { DraftLetter } from "../../app/api/lib/cv-pipeline/types";

const FORMS: LetterForms = {
  closings: ["Sincerely,", "Kind regards,"],
  openings: ["Dear", "Hello"],
  addressees: ["Hiring Team", "Hiring Manager", "Team"],
  titles: ["Ms", "Dr"],
  maxNameWords: 4,
};

const REQUEST = { company: "Fernhollow Freight", jobDescription: "We need a product engineer. Questions go to Odalys Quillfeather, our lead." };

function letter(greeting: string, closing: string): DraftLetter {
  return { greeting, paragraphs: [{ text: "One paragraph.", factIds: ["e0.b0"] }], closing };
}

describe("closeLetterForms: the closing", () => {
  it("prints the configured closing it matches, whatever the case or punctuation", () => {
    for (const [written, printed] of [["Sincerely,", "Sincerely,"], ["sincerely", "Sincerely,"], ["  KIND   regards!! ", "Kind regards,"]]) {
      const result = closeLetterForms(letter("Dear Hiring Team,", written), REQUEST, FORMS);
      assert.equal(result.letter.closing, printed, written);
      assert.deepEqual(result.replaced, []);
    }
  });

  it("replaces anything else by the first configured closing, so a claim cannot be printed there", () => {
    for (const written of ["I managed a department", "Sincerely, having managed a department,", "Kind", ""]) {
      const result = closeLetterForms(letter("Dear Hiring Team,", written), REQUEST, FORMS);
      assert.equal(result.letter.closing, "Sincerely,", written);
      assert.deepEqual(result.replaced, ["closing"]);
    }
  });
});

describe("closeLetterForms: the greeting", () => {
  it("keeps an opening word followed by a generic addressee, the company, or a name from the posting", () => {
    const kept = [
      "Dear Hiring Team,",
      "dear hiring manager:",
      "Hello team",
      "Dear Fernhollow Freight,",
      "Dear  Fernhollow Freight team,",
      "Dear Fernhollow Freight Hiring Team,",
      "Dear Odalys Quillfeather,",
      "Dear Odalys,",
      "Dear Ms. Quillfeather,",
      "Dear Dr Quillfeather:",
    ];
    for (const written of kept) {
      const result = closeLetterForms(letter(written, "Sincerely,"), REQUEST, FORMS);
      assert.equal(result.letter.greeting, written.replace(/\s+/g, " ").trim(), written);
      assert.deepEqual(result.replaced, [], written);
    }
  });

  it("replaces anything else by the default greeting", () => {
    const refused = [
      "As a manager of a department, hello,",
      "Dear Team, I managed a department,",
      "Dear Zephyrine Marlowe,",
      "Dear Quill,",
      "Dear lead,",
      "Dear Mx. Quillfeather,",
      "Dear Ms.,",
      "Dear Other Company team,",
      "Dear",
      "Greetings Hiring Team,",
      "",
    ];
    for (const written of refused) {
      const result = closeLetterForms(letter(written, "Sincerely,"), REQUEST, FORMS);
      assert.equal(result.letter.greeting, "Dear Hiring Team,", written);
      assert.deepEqual(result.replaced, ["greeting"], written);
    }
  });

  it("does not take a name that stands in the posting only inside a longer word", () => {
    const greet = (name: string, jobDescription: string): string =>
      closeLetterForms(letter(`Dear ${name},`, "Sincerely,"), { jobDescription }, FORMS).letter.greeting;
    const inside = [
      "Questions go to Marenka.", // at the start of a longer word
      "Ask for Tamaren today.", // at the end
      "The Tamarenka team is hiring.", // in the middle
      "Desk Maren7 is free.", // a digit counts as part of the word
      "Seat 7Maren is free.",
      "Write to Maren\u00e9 Holt.", // so does a letter outside ASCII
      "Write to \u00c9maren Holt.",
      "Our maren is a sea view.", // same letters, other case
    ];
    for (const jobDescription of inside) assert.equal(greet("Maren", jobDescription), "Dear Hiring Team,", jobDescription);

    const whole = [
      "Maren",
      "Maren leads the team.",
      "Write to Maren",
      "Write to (Maren), please.",
      "Write to Maren's team.",
      "Write to Maren-Holt.",
      "The Marenka team is hiring. Write to Maren.", // inside a longer word first, on its own later
      "MarenMaren and Maren", // overlapping near misses before the whole word
    ];
    for (const jobDescription of whole) assert.equal(greet("Maren", jobDescription), "Dear Maren,", jobDescription);
    assert.equal(greet("Maren Holt", "Write to Maren Holt, our lead."), "Dear Maren Holt,");
    assert.equal(greet("Maren Holt", "Write to Maren Holtz, our lead."), "Dear Hiring Team,");
    assert.equal(greet("Maren Holt", "Maren. Holt is the town."), "Dear Hiring Team,", "the words must stand together as written");
  });

  it("takes a name of as many words as configured, and no longer one", () => {
    const request = { jobDescription: "Write to Ana Beatriz Costa Lima Duarte, our lead." };
    const greet = (name: string, maxNameWords: number): string =>
      closeLetterForms(letter(`Dear ${name},`, "Sincerely,"), request, { ...FORMS, maxNameWords }).letter.greeting;
    assert.equal(greet("Ana Beatriz Costa Lima", 4), "Dear Ana Beatriz Costa Lima,");
    assert.equal(greet("Ana Beatriz Costa Lima Duarte", 4), "Dear Hiring Team,");
    assert.equal(greet("Ana Beatriz Costa Lima Duarte", 5), "Dear Ana Beatriz Costa Lima Duarte,");
    assert.equal(greet("Ana Beatriz", 1), "Dear Hiring Team,");
    assert.equal(greet("Ana", 1), "Dear Ana,");
  });

  it("does not take a company that was not given for one", () => {
    const result = closeLetterForms(letter("Dear Fernhollow Freight team,", "Sincerely,"), { jobDescription: "A posting." }, FORMS);
    assert.equal(result.letter.greeting, "Dear Hiring Team,");
  });

  it("leaves the paragraphs alone", () => {
    const written = letter("Hey!", "Cheers");
    assert.equal(closeLetterForms(written, REQUEST, FORMS).letter.paragraphs, written.paragraphs);
  });
});

describe("getLetterForms", () => {
  const KEYS = ["CV_LETTER_CLOSINGS", "CV_LETTER_GREETING_OPENINGS", "CV_LETTER_GENERIC_ADDRESSEES", "CV_LETTER_TITLES", "CV_LETTER_MAX_NAME_WORDS"];
  afterEach(() => {
    for (const key of KEYS) delete process.env[key];
  });

  it("has defaults whose first entries make the default greeting and closing", () => {
    const forms = getLetterForms();
    const result = closeLetterForms(letter("", ""), REQUEST, forms);
    assert.equal(result.letter.greeting, "Dear Hiring Team,");
    assert.equal(result.letter.closing, "Sincerely,");
  });

  it("reads lists separated by a vertical bar, trimmed", () => {
    process.env.CV_LETTER_CLOSINGS = " With thanks, | Regards, ";
    process.env.CV_LETTER_GREETING_OPENINGS = "Hello";
    process.env.CV_LETTER_GENERIC_ADDRESSEES = "Recruiting Team|Team";
    process.env.CV_LETTER_TITLES = "Prof";
    assert.deepEqual(getLetterForms(), { closings: ["With thanks,", "Regards,"], openings: ["Hello"], addressees: ["Recruiting Team", "Team"], titles: ["Prof"], maxNameWords: 4 });
  });

  it("reads the most words a person's name may have, 4 unless set, and refuses a value that is not a whole number in range", () => {
    assert.equal(getLetterForms().maxNameWords, 4);
    process.env.CV_LETTER_MAX_NAME_WORDS = "6";
    assert.equal(getLetterForms().maxNameWords, 6);
    for (const bad of ["0", "11", "2.5", "many"]) {
      process.env.CV_LETTER_MAX_NAME_WORDS = bad;
      assert.throws(() => getLetterForms(), /CV_LETTER_MAX_NAME_WORDS/, bad);
    }
  });

  it("refuses a closing, opening or addressee list that is set but empty, naming the variable", () => {
    for (const key of KEYS.slice(0, 3)) {
      process.env[key] = " | ";
      assert.throws(() => getLetterForms(), new RegExp(key));
      delete process.env[key];
    }
  });

  it("refuses an entry that could not be printed, naming the variable and not the entry", () => {
    process.env.CV_LETTER_CLOSINGS = "Sincerely,|**MARKER**";
    assert.throws(() => getLetterForms(), (error: Error) => error.message.includes("CV_LETTER_CLOSINGS") && !error.message.includes("MARKER"));
  });
});

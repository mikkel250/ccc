import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { toPrintableText } from "../../app/api/lib/cv-pipeline/printable";

const rejected = (path: string) => ({ message: `Could not build .docx: unprintable text at ${path}` });

describe("toPrintableText", () => {
  for (const [artifact, text] of [
    ["a fact id", "Built tools [e1.b4]"],
    ["a list of fact ids", "Built tools [e0.s3.b2, sk3]."],
    ["a document fact id", "Built tools [d1.57]"],
    ["a skill fact id", "[sk3] Built tools"],
    ["a placeholder", "Dear [Company]"],
    ["a placeholder of several words", "Sincerely, [Your Name]"],
    ["a double-braced placeholder", "Joining {{company}} would suit me"],
    ["a braced placeholder", "Joining {Company} would suit me"],
    ["an angle-bracket placeholder", "Joining <company> would suit me"],
    ["an angle-bracket placeholder at the start", "<Your Name>"],
    ["bold asterisks", "Built **tools** quickly"],
    ["unbalanced bold asterisks", "Built **tools quickly"],
    ["bold underscores", "Built __tools__ quickly"],
    ["asterisk emphasis", "Built *tools* quickly"],
    ["underscore emphasis", "Built _tools_ quickly"],
    ["a leading heading mark", "## Experience"],
    ["a Markdown link", "See [the site](https://example.com)"],
    ["a numbered Markdown link", "See [1](https://example.com)"],
    ["backticks", "Ran `make` daily"],
    ["a line break", "Kind regards,\nRobin"],
    ["a carriage return", "Kind regards,\rRobin"],
    ["a bell character", "dry\u0007 summers"],
    ["a C1 control character", "dry\u0085 summers"],
  ]) {
    it(`rejects ${artifact}, naming the field and not the text`, () => {
      assert.throws(
        () => toPrintableText({ sections: [{ bullets: ["Fine.", text] }] }),
        rejected("sections[0].bullets[1]")
      );
    });
  }

  it("leaves ordinary punctuation and technical names alone", () => {
    const fine = [
      "C#, C++, .NET, Node.js and F#",
      "R&D (pilot, 2023) / CI/CD: cut cost by 40% to $1,200; €5 and £3!",
      "Cut latency from <100 ms to <10 ms, so a < b and b > c",
      "Typed Result<T> and Array<string>",
      "snake_case_name, robin_example@example.com and *.ts or *.js files",
      "Ranked 1st, the #2 site, 5 * 3 * 2",
      "github.com/robin/dry_garden_tools",
    ];
    assert.deepEqual(toPrintableText(fine), fine);
  });

  it("allows URL characters in the link fields only", () => {
    const url = "https://example.com/__init__/_a_/**#top";
    assert.deepEqual(toPrintableText({ links: [{ url }], linkUrl: url }), { links: [{ url }], linkUrl: url });
    assert.throws(() => toPrintableText({ summary: url }), rejected("summary"));
  });

  it("still refuses placeholders and control characters in a link field", () => {
    for (const url of ["https://[Company].example", "https://<company>/", "https://{{site}}", "https://a\n.example"]) {
      assert.throws(() => toPrintableText({ links: [{ url }] }), rejected("links[0].url"));
    }
  });

  it("turns tabs into spaces", () => {
    assert.deepEqual(toPrintableText({ summary: "one\t\ttwo", n: 3 }), { summary: "one two", n: 3 });
  });

  it("stays quick on long runs of opening marks", () => {
    const size = 200_000;
    const started = performance.now();
    for (const mark of ["[", "{", "<a", " *a", " _a", "](", " "]) {
      try {
        toPrintableText(mark.repeat(size));
      } catch {
        // Rejecting is fine; only the time matters here.
      }
    }
    assert.ok(performance.now() - started < 2000);
  });
});

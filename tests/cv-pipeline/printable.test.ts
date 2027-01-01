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
    ["an asterisk list item", "* x"],
    ["a hyphen list item", "- x"],
    ["a plus list item", "+ x"],
    ["a block quote", "> x"],
    ["a block quote without a space", ">x"],
    ["a heading", "# x"],
    ["a numbered list item", "1. x"],
    ["a numbered list item with a bracket", "2) x"],
    ["a three-digit numbered list item", "123. x"],
    ["a four-digit numbered list item", "1234) Built tools"],
    ["a sentence that starts with a year and a full stop", "2019. Moved"],
    ["a nested bracketed fact id", "Built tools [e0.b1[2]]"],
    ["an unclosed fact id", "Built tools [e0.b1"],
    ["a stray closing bracket", "Built tools]"],
    ["a stray closing brace", "Built tools}"],
    ["a bracketed number", "Cited [2] twice"],
    ["a bracketed type", "Typed Array[int] values"],
    ["a braced name", "Joining {name} would suit me"],
    ["empty brackets", "Returned [] early"],
    ["bold", "**x**"],
    ["emphasis", "*x*"],
    ["underscore emphasis alone", "_x_"],
    ["underscore bold alone", "__x__"],
    ["code", "`x`"],
    ["strikethrough", "~~x~~"],
    ["strikethrough inside a sentence", "Built ~~old~~ new tools"],
    ["a link", "[x](http://a.b)"],
    ["an image", "![x](http://a.b)"],
    ["an image with a numeric label", "See ![1](http://a.b)"],
    ["an HTML tag", "<b>x</b>"],
    ["an HTML tag inside a sentence", "Built <b>tools</b> quickly"],
    ["a closing tag", "Built tools</b> quickly"],
    ["an HTML comment", "<!-- x -->"],
    ["a type parameter, which reads as a tag", "Typed Result<T> values"],
    ["an autolink", "See <https://example.com>"],
    ["a leading space", " x"],
    ["a trailing space", "x "],
    ["a leading tab", "\tx"],
    ["a trailing tab", "x\t"],
    ["a leading no-break space", "\u00a0x"],
    ["a leading hyphen", "-x"],
    ["a leading en dash", "– x"],
    ["a leading bullet glyph", "• x"],
    ["a leading vertical bar", "| x"],
    ["a thematic break", "---"],
    ["a leading at sign", "@robin"],
    ["a leading full stop before a space", ". x"],
    ["a leading tilde before a space", "~ x"],
    ["a hash on its own", "#"],
    ["a leading comparison before a letter", "<x ms"],
    ["an asterisk between numbers", "5 * 3"],
    ["a glob", "Linted the *.ts files"],
    ["an underscore before a word", "Kept _private fields"],
    ["an underscore after a word", "Kept trailing_ fields"],
    ["an underscore on its own", "a _ b"],
    ["a double underscore inside a word", "Called foo__bar"],
  ]) {
    it(`rejects ${artifact}, naming the field and not the text`, () => {
      assert.throws(
        () => toPrintableText({ sections: [{ bullets: ["Fine.", text] }] }),
        rejected("sections[0].bullets[1]")
      );
    });
  }

  for (const text of [
    "C#",
    "C++",
    ".NET",
    "R&D",
    "50%",
    "$1.2M",
    "CI/CD",
    "Node.js",
    "(2023)",
    "max_tokens",
    "a < b",
    "<5 ms",
    "robin@example.com",
    "~40% faster",
    "#1 in the region",
    "+1 415 555 0100",
    "€5 a head",
    '"Quoted" praise',
    "“Quoted” praise",
    "'Quoted' praise",
    "Élan and 日本語",
    "2019",
    "2019 to 2022",
    "3.5 years",
    "1.5x faster",
    "",
  ]) {
    it(`prints ${JSON.stringify(text)} as it is`, () => {
      assert.deepEqual(toPrintableText({ sections: [{ bullets: [text] }] }), { sections: [{ bullets: [text] }] });
    });
  }

  it("leaves ordinary punctuation and technical names alone", () => {
    const fine = [
      "C#, C++, .NET, Node.js and F#",
      "R&D (pilot, 2023) / CI/CD: cut cost by 40% to $1,200; €5 and £3!",
      "Cut latency from <100 ms to <10 ms, so a < b and b > c",
      "snake_case_name, robin_example@example.com and max_tokens",
      "Ranked 1st, the #2 site, about ~40% faster - or more",
      "github.com/robin/dry_garden_tools",
      "Springfield, ST  |  (555) 555-0100  |  robin@example.com",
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

  it("takes only an http or https URL without whitespace in a link field", () => {
    for (const url of ["http://example.com", "https://example.com/robin?tab=1#top"]) {
      assert.deepEqual(toPrintableText({ linkUrl: url }), { linkUrl: url });
    }
    for (const url of [
      "javascript:alert(1)",
      "mailto:robin@example.com",
      "ftp://example.com/robin",
      "example.com/robin",
      "https://",
      "https://exa mple.com",
      "https://example.com/a\tb",
      " https://example.com",
      "https://example.com ",
      "Robin's site",
    ]) {
      assert.throws(() => toPrintableText({ linkUrl: url }), rejected("linkUrl"), url);
    }
  });

  for (const url of ["https://?", "https://#fragment", "https://example.com:invalid", "https://"]) {
    it(`refuses ${url} in a link field, which is no URL`, () => {
      assert.throws(() => toPrintableText({ linkUrl: url }), rejected("linkUrl"));
    });
  }

  for (const url of ["https://example.com/robin", "HTTP://Example.com", "https://example.com:8443/a?b=c#d"]) {
    it(`takes ${url} in a link field as it is`, () => {
      assert.deepEqual(toPrintableText({ linkUrl: url }), { linkUrl: url });
    });
  }

  it("turns tabs into spaces", () => {
    assert.deepEqual(toPrintableText({ summary: "one\t\ttwo", n: 3 }), { summary: "one two", n: 3 });
  });

  it("stays quick on long runs of opening marks", () => {
    const size = 200_000;
    // Ordinary text first: a value the start rule refuses never reaches the other rules.
    const texts = ["[", "{", "<a", " *a", " _a", "](", " "].map((mark) => ({ summary: `Built ${mark.repeat(size)}` }));
    const long = `https://${"a".repeat(size)}`;
    const links = [long, `https://${"a.".repeat(size)}`, `${long} `, `${long}<`].map((linkUrl) => ({ linkUrl }));
    const started = performance.now();
    for (const doc of [...texts, ...links]) {
      try {
        toPrintableText(doc);
      } catch {
        // Rejecting is fine; only the time matters here.
      }
    }
    assert.ok(performance.now() - started < 2000);
  });
});

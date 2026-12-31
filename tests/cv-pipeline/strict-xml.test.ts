import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readStrictXml, type XmlOptions } from "../../app/api/lib/cv-pipeline/strict-xml";

function events(xml: string, options?: XmlOptions): string[] {
  const seen: string[] = [];
  readStrictXml(
    xml,
    {
      open: (name, attributes, path) =>
        seen.push(`open ${name} ${JSON.stringify([...attributes])} depth ${path.length}`),
      close: (name) => seen.push(`close ${name}`),
      text: (value) => {
        if (value.trim()) seen.push(`text ${value}`);
      },
    },
    options
  );
  return seen;
}

const MALFORMED = { message: "Malformed XML" };

describe("readStrictXml", () => {
  it("reports elements, decoded attributes and decoded text in document order", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><a k='&lt;1&gt;'>\n <w:b w:val="2"/>x &#38; y<![CDATA[ <z> ]]></a>\n`;
    assert.deepEqual(events(xml), [
      'open a [["k","<1>"]] depth 1',
      'open w:b [["w:val","2"]] depth 2',
      "close w:b",
      "text x & y",
      "text  <z> ",
      "close a",
    ]);
  });

  for (const [problem, xml] of [
    ["an element name that starts with a digit", "<a><1bad/></a>"],
    ["a surrogate character reference", "<a>&#xD800;</a>"],
    ["]]> in text", "<a>x ]]> y</a>"],
    ["-- inside a comment", "<a><!-- x -- y --></a>"],
    ["a control character reference", "<a>&#x1;</a>"],
    ["a control character reference under XML 1.1", '<?xml version="1.1"?><a>&#x1;</a>'],
    ["a declared encoding other than UTF-8", '<?xml version="1.0" encoding="UTF-16"?><a/>'],
    ["an XML declaration after the start", '<a/><?xml version="1.0"?>'],
    ["an entity declaration in the body", '<a><!ENTITY x "y"></a>'],
    ["an entity no document may define", "<a>&constructor;</a>"],
    ["an unclosed element", "<a><b></a>"],
    ["two roots", "<a/><b/>"],
    ["text outside the root", "<a/>tail"],
    ["an empty document", ""],
  ]) {
    it(`refuses ${problem}`, () => {
      assert.throws(() => events(xml), MALFORMED);
    });
  }

  it("refuses a DOCTYPE unless the caller allows one, and an internal subset always", () => {
    const plain = '<!DOCTYPE html PUBLIC "-//X//EN" "x.dtd"><a>z</a>';
    assert.throws(() => events(plain), MALFORMED);
    assert.deepEqual(events(plain, { allowDoctype: true }), ["open a [] depth 1", "text z", "close a"]);
    for (const xml of ['<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>', '<!DOCTYPE a [<!ENTITY x "y">]><a>z</a>']) {
      assert.throws(() => events(xml, { allowDoctype: true }), MALFORMED);
    }
  });

  it("reports nothing after the first error", () => {
    const seen: string[] = [];
    const handlers = { open: (name: string) => seen.push(name), close: () => {}, text: () => {} };
    assert.throws(() => readStrictXml("<a><b/><1bad/><c/></a>", handlers), MALFORMED);
    assert.deepEqual(seen, ["a", "b"]);
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readXml } from "../../app/api/lib/cv-pipeline/xml-reader";

function events(xml: string): string[] {
  const seen: string[] = [];
  readXml(xml, {
    open: (name, attributes, path) =>
      seen.push(`open ${name} ${JSON.stringify([...attributes])} depth ${path.length}`),
    close: (name) => seen.push(`close ${name}`),
    text: (value) => {
      if (value.trim()) seen.push(`text ${value}`);
    },
  });
  return seen;
}

describe("readXml", () => {
  it("reports elements, decoded attributes and decoded text in document order", () => {
    const xml = `<!DOCTYPE html PUBLIC "-//X//EN" "x.dtd"><a k='&lt;1&gt;'>\n <b/>x &#38; y</a>`;
    assert.deepEqual(events(xml), [
      'open a [["k","<1>"]] depth 1',
      "open b [] depth 2",
      "close b",
      "text x & y",
      "close a",
    ]);
  });

  it("refuses a doctype that declares entities", () => {
    assert.throws(() => events('<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>'), { message: "Malformed XML" });
  });

  it("refuses names that object prototypes would answer for", () => {
    assert.throws(() => events("<a>&constructor;</a>"), { message: "Malformed XML" });
  });
});

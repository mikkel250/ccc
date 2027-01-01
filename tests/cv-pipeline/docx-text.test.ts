import { describe, it } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { docxToText } from "../../app/api/lib/cv-pipeline/docx-text";

const BODY = [
  `<w:p><w:r><w:t>Robin Example</w:t></w:r></w:p>`,
  `<w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="9000"/></w:tabs></w:pPr>`,
  `<w:r><w:t>Gardener</w:t></w:r><w:r><w:tab/><w:t>2020</w:t></w:r></w:p>`,
  `<w:p/>`,
  `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>`,
  `<w:r><w:t xml:space="preserve">Pruned roses &amp; </w:t></w:r><w:r><w:t>hedges &#x2013; &#60;weekly&#62;</w:t></w:r></w:p>`,
  `<w:p><w:r><w:t>Dear team,</w:t><w:br/><w:t>Hello</w:t></w:r></w:p>`,
].join("");

async function zipDocx(body: string, compression: "STORE" | "DEFLATE"): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer", compression });
}

async function zipXml(xml: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("word/document.xml", xml);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/** Offset of the central-directory record of `name`. */
function directoryRecord(zip: Buffer, name: string): number {
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  for (let at = zip.indexOf(signature); at >= 0; at = zip.indexOf(signature, at + 4)) {
    if (zip.subarray(at + 46, at + 46 + zip.readUInt16LE(at + 28)).toString() === name) return at;
  }
  throw new Error(`${name} is not in the directory`);
}

/** Offset of the first stored byte of `name`. */
function dataStart(zip: Buffer, name: string): number {
  const local = zip.readUInt32LE(directoryRecord(zip, name) + 42);
  return local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
}

const DOCUMENT = "word/document.xml";
/** A first deflate byte naming the reserved block type, which no inflater accepts. */
const BAD_DEFLATE_BLOCK = 0x07;
const COMPRESSED_SIZE_AT = 20;
const SIZE_AT = 24;
const METHOD_AT = 10;

async function withEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const previous = Object.keys(values).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const EXPECTED = "Robin Example\nGardener\t2020\n• Pruned roses & hedges – <weekly>\nDear team,\nHello";
const GENERIC = /^Could not read \.docx file$/;

describe("docxToText", () => {
  for (const compression of ["STORE", "DEFLATE"] as const) {
    it(`keeps paragraph order, tabs and bullet marks (${compression})`, async () => {
      assert.equal(await docxToText(await zipDocx(BODY, compression)), EXPECTED);
    });
  }

  it("reads a tracked change as the text it leaves: a deletion is gone and a moved paragraph is read once, where it now is", async () => {
    const body = [
      `<w:p><w:r><w:t>Kept line</w:t></w:r><w:del w:id="1"><w:r><w:delText> and a cut phrase</w:delText></w:r></w:del></w:p>`,
      `<w:p><w:moveFromRangeStart w:id="2" w:name="move1"/><w:moveFrom w:id="3"><w:r><w:t>Moved line</w:t></w:r></w:moveFrom><w:moveFromRangeEnd w:id="2"/></w:p>`,
      `<w:p><w:r><w:t>Middle line</w:t></w:r></w:p>`,
      `<w:p><w:moveToRangeStart w:id="4" w:name="move1"/><w:moveTo w:id="5"><w:r><w:t>Moved line</w:t></w:r></w:moveTo><w:moveToRangeEnd w:id="4"/></w:p>`,
    ].join("");
    assert.equal(await docxToText(await zipDocx(body, "DEFLATE")), "Kept line\nMiddle line\nMoved line");
  });

  it("rejects a truncated buffer with a generic error", async () => {
    const whole = await zipDocx(BODY, "DEFLATE");
    for (const cut of [0, 10, Math.floor(whole.length / 2), whole.length - 1]) {
      await assert.rejects(docxToText(whole.subarray(0, cut)), { message: GENERIC });
    }
  });

  it("rejects a non-zip buffer and a zip without a document part", async () => {
    await assert.rejects(docxToText(Buffer.from("plain text, not a zip")), { message: GENERIC });
    const zip = new JSZip();
    zip.file("other.xml", "<a/>");
    const other = await zip.generateAsync({ type: "nodebuffer" });
    await assert.rejects(docxToText(other), { message: GENERIC });
  });

  it("rejects an entry flagged as encrypted", async () => {
    const buf = Buffer.from(await zipDocx(BODY, "DEFLATE"));
    const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    for (let at = buf.indexOf(signature); at >= 0; at = buf.indexOf(signature, at + 4)) {
      buf.writeUInt16LE(buf.readUInt16LE(at + 8) | 1, at + 8);
    }
    await assert.rejects(docxToText(buf), { message: GENERIC });
  });

  for (const [problem, xml] of [
    ["an unclosed element", "<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p>"],
    ["a mismatched closing tag", "<w:document><w:body><w:p><w:t>Hello</w:r></w:p></w:body></w:document>"],
    ["a truncated tag", "<w:document><w:body><w:p><w:t>Hello</w:t></w:p></w:body></w:docu"],
    ["a stray <", "<w:document><w:body><w:p><w:t>a < b</w:t></w:p></w:body></w:document>"],
    ["an unterminated entity", "<w:document><w:body><w:p><w:t>Salt &amp pepper</w:t></w:p></w:body></w:document>"],
    ["an unknown entity", "<w:document><w:body><w:p><w:t>&nbsp;</w:t></w:p></w:body></w:document>"],
    ["an impossible character reference", "<w:document><w:body><w:p><w:t>&#x110000;</w:t></w:p></w:body></w:document>"],
    ["a control character", "<w:document><w:body><w:p><w:t>a\u0000b</w:t></w:p></w:body></w:document>"],
    ["an unterminated attribute", '<w:document><w:body><w:p w:val="1></w:p></w:body></w:document>'],
    ["an unquoted attribute", "<w:document><w:body><w:p w:val=1></w:p></w:body></w:document>"],
    ["a repeated attribute", '<w:document><w:body><w:p a="1" a="2"/></w:body></w:document>'],
    ["an unterminated comment", "<w:document><w:body></w:body><!-- </w:document>"],
    ["text after the root closes", "<w:document><w:body></w:body></w:document>tail"],
    ["a second root", "<w:document><w:body></w:body></w:document><w:document/>"],
    ["no w:body", "<w:document><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:document>"],
    ["another root element", "<html><w:body></w:body></html>"],
    ["nothing at all", ""],
    ["an element name that starts with a digit", "<w:document><w:body><1bad/></w:body></w:document>"],
    ["a surrogate character reference", "<w:document><w:body><w:p><w:t>&#xD800;</w:t></w:p></w:body></w:document>"],
    ["]]> in text", "<w:document><w:body><w:p><w:t>a ]]> b</w:t></w:p></w:body></w:document>"],
    ["-- inside a comment", "<w:document><w:body><!-- a -- b --><w:p><w:t>Hello</w:t></w:p></w:body></w:document>"],
    ["a DOCTYPE", '<!DOCTYPE w:document SYSTEM "x.dtd"><w:document><w:body></w:body></w:document>'],
    ["a declared entity", '<!DOCTYPE w:document [<!ENTITY x "y">]><w:document><w:body><w:p><w:t>&x;</w:t></w:p></w:body></w:document>'],
    ["a declared entity that is never used", '<!DOCTYPE w:document [<!ENTITY x "y">]><w:document><w:body></w:body></w:document>'],
    ["XML 1.1, which allows control characters", '<?xml version="1.1"?><w:document><w:body><w:p><w:t>&#x1;</w:t></w:p></w:body></w:document>'],
    ["a declared encoding other than UTF-8", '<?xml version="1.0" encoding="UTF-16"?><w:document><w:body></w:body></w:document>'],
  ]) {
    it(`rejects ${problem} with a generic error`, async () => {
      await assert.rejects(docxToText(await zipXml(xml)), { message: GENERIC });
    });
  }

  it("rejects a document part that is not UTF-8", async () => {
    const zip = new JSZip();
    zip.file("word/document.xml", Buffer.from("<w:document><w:body>\xff</w:body></w:document>", "latin1"));
    await assert.rejects(docxToText(await zip.generateAsync({ type: "nodebuffer" })), { message: GENERIC });
  });

  it("reads comments, CDATA, a byte order mark and > inside an attribute", async () => {
    const xml = [
      '\ufeff<?xml version="1.0"?>\n<!-- made by hand --><w:document a="x>y"><w:body>',
      "<w:p><w:r><w:t><![CDATA[a < b]]><!-- note --> &apos;c&quot;</w:t></w:r></w:p>",
      "</w:body></w:document>\n",
    ].join("");
    assert.equal(await docxToText(await zipXml(xml)), `a < b 'c"`);
  });

  it("handles 2 MB of adversarial input quickly", async () => {
    const size = 2 * 1024 * 1024;
    const open = "<w:document><w:body>";
    const hostile = [
      open + "<".repeat(size),
      open + '<a b="'.repeat(size / 6),
      open + "<a " + 'b="" '.repeat(size / 5),
      open + "<a" + " ".repeat(size),
      open + "<w:p><w:t>" + "&".repeat(size),
      open + "<!--".repeat(size / 4),
      open + "<a>".repeat(size / 3),
      open + "<w:p><w:t>&" + "a".repeat(size),
    ];
    const archives = await Promise.all(hostile.map(zipXml));
    const breaks = `${open}<w:p><w:r>${"<w:br/>".repeat(size / 7)}<w:t>end</w:t></w:r></w:p></w:body></w:document>`;
    const valid = await zipXml(breaks);
    // CPU time of this process, not wall time: other test files run alongside and would stretch a wall clock.
    const started = process.cpuUsage();
    for (const buf of archives) await assert.rejects(docxToText(buf), { message: GENERIC });
    assert.ok((await docxToText(valid)).endsWith("\nend"));
    const used = process.cpuUsage(started);
    assert.ok((used.user + used.system) / 1000 < 3000);
  });

  it("bounds the inflated size of the document part through CV_DOCX_TEXT_MAX_BYTES", async () => {
    const big = `<w:p><w:r><w:t>${"a".repeat(5000)}</w:t></w:r></w:p>`;
    await withEnv({ CV_DOCX_TEXT_MAX_BYTES: "1000" }, async () => {
      for (const compression of ["STORE", "DEFLATE"] as const) {
        await assert.rejects(docxToText(await zipDocx(big, compression)), { message: GENERIC });
      }
    });
  });
});

describe("docxToText archive checks", () => {
  const add = (zip: Buffer, at: number, delta: number) => zip.writeUInt32LE(zip.readUInt32LE(at) + delta, at);
  const damage: [string, (zip: Buffer) => void][] = [
    ["a declared size above the real one", (zip) => add(zip, directoryRecord(zip, DOCUMENT) + SIZE_AT, 1)],
    ["a declared size below the real one", (zip) => add(zip, directoryRecord(zip, DOCUMENT) + SIZE_AT, -1)],
    ["compressed data cut short", (zip) => add(zip, directoryRecord(zip, DOCUMENT) + COMPRESSED_SIZE_AT, -1)],
    ["an unsupported compression method", (zip) => zip.writeUInt16LE(12, directoryRecord(zip, DOCUMENT) + METHOD_AT)],
  ];
  for (const compression of ["STORE", "DEFLATE"] as const) {
    for (const [problem, apply] of damage) {
      it(`rejects ${problem} (${compression})`, async () => {
        const zip = Buffer.from(await zipDocx(BODY, compression));
        apply(zip);
        await assert.rejects(docxToText(zip), { message: GENERIC });
      });
    }

    it(`reads an archive written as a stream, with data descriptors (${compression})`, async () => {
      const zip = new JSZip();
      zip.file(DOCUMENT, `<w:document><w:body>${BODY}</w:body></w:document>`);
      const streamed = Buffer.from(await zip.generateAsync({ type: "nodebuffer", compression, streamFiles: true }));
      // Bit 3 of the flags: sizes and CRC follow the data.
      assert.equal(streamed.readUInt16LE(directoryRecord(streamed, DOCUMENT) + 8) & 8, 8);
      assert.equal(await docxToText(streamed), EXPECTED);
    });
  }

  it("rejects a document part whose data does not inflate", async () => {
    const zip = Buffer.from(await zipDocx(BODY, "DEFLATE"));
    zip.writeUInt8(BAD_DEFLATE_BLOCK, dataStart(zip, DOCUMENT));
    await assert.rejects(docxToText(zip), { message: GENERIC });
  });

  it("refuses a file larger than CV_DOCX_MAX_BYTES", async () => {
    const zip = await zipDocx(BODY, "DEFLATE");
    await withEnv({ CV_DOCX_MAX_BYTES: String(zip.length - 1) }, () =>
      assert.rejects(docxToText(zip), { message: GENERIC })
    );
  });

  /** A .docx whose `name` entry is 64 MiB of zeros in under 1 MiB of archive. */
  async function zipWithHugeEntry(name: string): Promise<Buffer> {
    const zip = new JSZip();
    zip.file(DOCUMENT, `<w:document><w:body>${BODY}</w:body></w:document>`);
    zip.file(name, Buffer.alloc(64 * 1024 * 1024));
    const archive = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 1 } });
    assert.ok(archive.length < 1024 * 1024);
    return archive;
  }

  /** CPU time of this process, not wall time: other test files run alongside. */
  async function cpuMs(run: () => Promise<unknown>): Promise<number> {
    const started = process.cpuUsage();
    await run();
    const used = process.cpuUsage(started);
    return (used.user + used.system) / 1000;
  }

  const inflate = async (archive: Buffer, name: string) => (await JSZip.loadAsync(archive)).file(name)!.async("nodebuffer");

  it("reads past another entry without inflating it", async () => {
    const media = "word/media/blank.bin";
    const archive = await zipWithHugeEntry(media);
    const wholeMs = await cpuMs(() => inflate(archive, media));
    let text = "";
    const readMs = await cpuMs(() =>
      withEnv({ CV_DOCX_MAX_BYTES: String(1024 * 1024) }, async () => {
        text = await docxToText(archive);
      })
    );
    assert.equal(text, EXPECTED);
    assert.ok(readMs < wholeMs / 3, `read in ${readMs} ms; inflating the other entry takes ${wholeMs} ms`);
  });

  it("refuses an archive where another entry's name resolves to the document part", async () => {
    const zip = new JSZip();
    zip.file(DOCUMENT, `<w:document><w:body>${BODY}</w:body></w:document>`);
    zip.file("word/media/../document.xml", `<w:document><w:body><w:p><w:r><w:t>Swapped</w:t></w:r></w:p></w:body></w:document>`);
    const archive = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    assert.ok(archive.includes("word/media/../document.xml"));
    await assert.rejects(docxToText(archive), { message: GENERIC });
  });

  it("stops inflating a document part that expands far past its limit", async () => {
    const zip = new JSZip();
    zip.file(DOCUMENT, Buffer.alloc(64 * 1024 * 1024));
    const archive = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 1 } });
    const wholeMs = await cpuMs(() => inflate(archive, DOCUMENT));
    const refusedMs = await cpuMs(() =>
      withEnv({ CV_DOCX_TEXT_MAX_BYTES: String(1024 * 1024) }, () =>
        assert.rejects(docxToText(archive), { message: GENERIC })
      )
    );
    assert.ok(refusedMs < wholeMs / 3, `refused in ${refusedMs} ms; inflating everything takes ${wholeMs} ms`);
  });
});

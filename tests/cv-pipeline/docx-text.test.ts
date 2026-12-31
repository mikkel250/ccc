import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { crc32, deflateRawSync } from "node:zlib";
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

interface HeaderFields {
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  name: string;
  extra: Buffer;
}

interface ArchiveOptions {
  method?: 0 | 8;
  /** Applied to both headers, before `local` and `central`. */
  both?: Partial<HeaderFields>;
  local?: Partial<HeaderFields>;
  central?: Partial<HeaderFields> & { offset?: number; copies?: number };
  /** Changes to the stored bytes after the CRC was taken. */
  data?: (bytes: Buffer) => Buffer;
  end?: { entries?: number; disk?: number };
  tail?: Buffer;
}

const PLAIN_XML = Buffer.from("<w:document><w:body><w:p><w:r><w:t>Plain words</w:t></w:r></w:p></w:body></w:document>");

/** A one-part archive built by hand, so single header fields can be made wrong. */
function archive(options: ArchiveOptions = {}): Buffer {
  const method = options.method ?? 0;
  const packed = method === 8 ? deflateRawSync(PLAIN_XML) : Buffer.from(PLAIN_XML);
  const data = options.data ? options.data(packed) : packed;
  const real: HeaderFields = {
    flags: 0,
    method,
    crc: crc32(PLAIN_XML),
    compressedSize: data.length,
    size: PLAIN_XML.length,
    name: "word/document.xml",
    extra: Buffer.alloc(0),
    ...options.both,
  };
  const header = (length: number, signature: number, at: number, fields: HeaderFields) => {
    const out = Buffer.alloc(length);
    out.writeUInt32LE(signature, 0);
    out.writeUInt16LE(fields.flags, at);
    out.writeUInt16LE(fields.method, at + 2);
    out.writeUInt32LE(fields.crc, at + 8);
    out.writeUInt32LE(fields.compressedSize, at + 12);
    out.writeUInt32LE(fields.size, at + 16);
    out.writeUInt16LE(Buffer.byteLength(fields.name), at + 20);
    out.writeUInt16LE(fields.extra.length, at + 22);
    return out;
  };
  const localFields = { ...real, ...options.local };
  const localPart = Buffer.concat([
    header(30, 0x04034b50, 6, localFields),
    Buffer.from(localFields.name),
    localFields.extra,
    data,
  ]);
  const centralFields = { ...real, ...options.central };
  const record = header(46, 0x02014b50, 8, centralFields);
  record.writeUInt32LE(options.central?.offset ?? 0, 42);
  const copies = options.central?.copies ?? 1;
  const directory = Buffer.concat(
    Array.from({ length: copies }, () => [record, Buffer.from(centralFields.name), centralFields.extra]).flat()
  );
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(options.end?.disk ?? 0, 4);
  end.writeUInt16LE(options.end?.entries ?? copies, 8);
  end.writeUInt16LE(options.end?.entries ?? copies, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(localPart.length, 16);
  return Buffer.concat([localPart, directory, end, options.tail ?? Buffer.alloc(0)]);
}

const EXPECTED = "Robin Example\nGardener\t2020\n• Pruned roses & hedges – <weekly>\nDear team,\nHello";
const GENERIC = /^Could not read \.docx file$/;

describe("docxToText", () => {
  for (const compression of ["STORE", "DEFLATE"] as const) {
    it(`keeps paragraph order, tabs and bullet marks (${compression})`, async () => {
      assert.equal(docxToText(await zipDocx(BODY, compression)), EXPECTED);
    });
  }

  it("rejects a truncated buffer with a generic error", async () => {
    const whole = await zipDocx(BODY, "DEFLATE");
    for (const cut of [0, 10, Math.floor(whole.length / 2), whole.length - 1]) {
      assert.throws(() => docxToText(whole.subarray(0, cut)), { message: GENERIC });
    }
  });

  it("rejects a non-zip buffer and a zip without a document part", async () => {
    assert.throws(() => docxToText(Buffer.from("plain text, not a zip")), { message: GENERIC });
    const zip = new JSZip();
    zip.file("other.xml", "<a/>");
    const other = await zip.generateAsync({ type: "nodebuffer" });
    assert.throws(() => docxToText(other), { message: GENERIC });
  });

  it("rejects an entry flagged as encrypted", async () => {
    const buf = Buffer.from(await zipDocx(BODY, "DEFLATE"));
    const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    for (let at = buf.indexOf(signature); at >= 0; at = buf.indexOf(signature, at + 4)) {
      buf.writeUInt16LE(buf.readUInt16LE(at + 8) | 1, at + 8);
    }
    assert.throws(() => docxToText(buf), { message: GENERIC });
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
  ]) {
    it(`rejects ${problem} with a generic error`, async () => {
      const buf = await zipXml(xml);
      assert.throws(() => docxToText(buf), { message: GENERIC });
    });
  }

  it("rejects a document part that is not UTF-8", async () => {
    const zip = new JSZip();
    zip.file("word/document.xml", Buffer.from("<w:document><w:body>\xff</w:body></w:document>", "latin1"));
    const buf = await zip.generateAsync({ type: "nodebuffer" });
    assert.throws(() => docxToText(buf), { message: GENERIC });
  });

  it("reads comments, CDATA, a byte order mark and > inside an attribute", async () => {
    const xml = [
      '\ufeff<?xml version="1.0"?>\n<!-- made by hand --><w:document a="x>y"><w:body>',
      "<w:p><w:r><w:t><![CDATA[a < b]]><!-- note --> &apos;c&quot;</w:t></w:r></w:p>",
      "</w:body></w:document>\n",
    ].join("");
    assert.equal(docxToText(await zipXml(xml)), `a < b 'c"`);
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
    ];
    const archives = await Promise.all(hostile.map(zipXml));
    const breaks = `${open}<w:p><w:r>${"<w:br/>".repeat(size / 7)}<w:t>end</w:t></w:r></w:p></w:body></w:document>`;
    const valid = await zipXml(breaks);
    const started = performance.now();
    for (const buf of archives) assert.throws(() => docxToText(buf), { message: GENERIC });
    assert.ok(docxToText(valid).endsWith("\nend"));
    assert.ok(performance.now() - started < 3000);
  });

  it("bounds the inflated size through CV_DOCX_TEXT_MAX_BYTES", async () => {
    const big = `<w:p><w:r><w:t>${"a".repeat(5000)}</w:t></w:r></w:p>`;
    const previous = process.env.CV_DOCX_TEXT_MAX_BYTES;
    process.env.CV_DOCX_TEXT_MAX_BYTES = "1000";
    try {
      for (const compression of ["STORE", "DEFLATE"] as const) {
        const buf = await zipDocx(big, compression);
        assert.throws(() => docxToText(buf), { message: GENERIC });
      }
    } finally {
      if (previous === undefined) delete process.env.CV_DOCX_TEXT_MAX_BYTES;
      else process.env.CV_DOCX_TEXT_MAX_BYTES = previous;
    }
  });
});

describe("docxToText zip checks", () => {
  for (const method of [0, 8] as const) {
    it(`reads a hand-built archive (method ${method})`, () => {
      assert.equal(docxToText(archive({ method })), "Plain words");
    });

    it(`takes sizes and CRC from the directory when a data descriptor follows (method ${method})`, () => {
      const zip = archive({ method, both: { flags: 8 }, local: { crc: 0, compressedSize: 0, size: 0 } });
      assert.equal(docxToText(zip), "Plain words");
    });
  }

  const changed = (bytes: Buffer) => Buffer.from(bytes.toString("latin1").replace("Plain", "Plan!"), "latin1");
  const zip64Extra = Buffer.from([1, 0, 0, 0]);
  const rejected: [string, ArchiveOptions][] = [
    ["altered stored bytes", { data: changed }],
    ["a wrong CRC", { method: 8, both: { crc: 1 } }],
    ["an inflated length below the declared one", { method: 8, both: { size: PLAIN_XML.length + 1 } }],
    ["an inflated length above the declared one", { method: 8, both: { size: PLAIN_XML.length - 1 } }],
    ["a stored entry whose two sizes differ", { both: { size: PLAIN_XML.length - 1 } }],
    ["a truncated deflate stream", { method: 8, data: (bytes) => bytes.subarray(0, -4) }],
    ["a local name that differs", { local: { name: "word/document.xmk" } }],
    ["a local method that differs", { local: { method: 8 } }],
    ["a local CRC that differs", { local: { crc: 1 } }],
    ["a local compressed size that differs", { local: { compressedSize: 1 } }],
    ["a local size that differs", { local: { size: 1 } }],
    ["a data descriptor flag on one header only", { local: { flags: 8 } }],
    ["data running past the directory", { both: { compressedSize: PLAIN_XML.length + 40, size: PLAIN_XML.length + 40 } }],
    ["a local offset outside the file", { central: { offset: 100_000 } }],
    ["an encrypted entry", { both: { flags: 1 } }],
    ["a local header marked encrypted", { local: { flags: 1 } }],
    ["strong encryption", { both: { flags: 0x40 } }],
    ["an unsupported method", { both: { method: 12 } }],
    ["a ZIP64 size marker", { central: { size: 0xffffffff } }],
    ["a ZIP64 offset marker", { central: { offset: 0xffffffff } }],
    ["a ZIP64 extra field in the directory", { central: { extra: zip64Extra } }],
    ["a ZIP64 extra field in the local header", { local: { extra: zip64Extra } }],
    ["a ZIP64 entry count", { end: { entries: 0xffff } }],
    ["more entries than the directory holds", { end: { entries: 2 } }],
    ["fewer entries than the directory holds", { central: { copies: 2 }, end: { entries: 1 } }],
    ["a second document part", { central: { copies: 2 } }],
    ["a split archive", { end: { disk: 1 } }],
    ["bytes after the end record", { tail: Buffer.from("x") }],
  ];
  for (const [problem, options] of rejected) {
    it(`rejects ${problem}`, () => {
      assert.throws(() => docxToText(archive(options)), { message: GENERIC });
    });
  }

  it("rejects a ZIP64 end-of-directory locator", () => {
    const zip = archive();
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    const spliced = Buffer.concat([zip.subarray(0, -22), locator, zip.subarray(-22)]);
    assert.throws(() => docxToText(spliced), { message: GENERIC });
  });
});

import { describe, it, expect } from "vitest";
import { deflateRawSync } from "node:zlib";
import { extractZipEntry, officeDocumentText, MAX_INFLATED_BYTES } from "../../src/utils/zip-extract.js";

/**
 * DOCX, XLSX, and PPTX are ZIP archives, and the attachments actually found on
 * a live Purdue course were a DOCX and an XLSX, not PDFs. This reader walks the
 * central directory rather than scanning for local header magic, because file
 * content can contain those same four bytes.
 */

interface Entry {
  name: string;
  content: Buffer;
  deflate?: boolean;
  /** Uncompressed size to write into the headers, when it should lie. */
  declaredSize?: number;
}

/** Build a real ZIP so the tests exercise parsing, not a fixture's shape. */
function buildZip(entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf-8");
    const stored = entry.deflate ? deflateRawSync(entry.content) : entry.content;
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14); // crc, unchecked by the reader
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(entry.declaredSize ?? entry.content.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const localBlock = Buffer.concat([local, name, stored]);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(entry.declaredSize ?? entry.content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));

    locals.push(localBlock);
    offset += localBlock.length;
  }

  const centralBlock = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBlock.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBlock, eocd]);
}

describe("extractZipEntry", () => {
  it("reads a stored entry", () => {
    const zip = buildZip([{ name: "a.txt", content: Buffer.from("hello") }]);
    expect(extractZipEntry(zip, "a.txt")?.toString()).toBe("hello");
  });

  it("reads a deflated entry", () => {
    const body = "x".repeat(500);
    const zip = buildZip([{ name: "b.txt", content: Buffer.from(body), deflate: true }]);
    expect(extractZipEntry(zip, "b.txt")?.toString()).toBe(body);
  });

  it("finds the right entry among several", () => {
    const zip = buildZip([
      { name: "first.txt", content: Buffer.from("one") },
      { name: "word/document.xml", content: Buffer.from("two"), deflate: true },
      { name: "last.txt", content: Buffer.from("three") },
    ]);
    expect(extractZipEntry(zip, "word/document.xml")?.toString()).toBe("two");
  });

  it("is not fooled by local header magic inside file content", () => {
    // A scanner looking for 0x04034b50 would find this and read garbage.
    const trap = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from("not really an entry"),
    ]);
    const zip = buildZip([
      { name: "trap.bin", content: trap },
      { name: "real.txt", content: Buffer.from("payload") },
    ]);
    expect(extractZipEntry(zip, "real.txt")?.toString()).toBe("payload");
  });

  it("returns null rather than throwing on bad input", () => {
    const zip = buildZip([{ name: "a.txt", content: Buffer.from("hello") }]);
    expect(extractZipEntry(zip, "missing.txt")).toBeNull();
    expect(extractZipEntry(zip.subarray(0, 12), "a.txt")).toBeNull();
    expect(extractZipEntry(Buffer.from("not a zip at all"), "a.txt")).toBeNull();
    expect(extractZipEntry(Buffer.alloc(0), "a.txt")).toBeNull();
  });
});

function worksheet(number: number, rows: string): Entry {
  return {
    name: `xl/worksheets/sheet${number}.xml`,
    content: Buffer.from(`<worksheet><sheetData>${rows}</sheetData></worksheet>`),
    deflate: true,
  };
}

describe("officeDocumentText", () => {
  it("pulls readable text out of a DOCX", () => {
    const xml =
      "<w:document><w:body><w:p><w:r><w:t>Lab 4 spec</w:t></w:r>" +
      "<w:r><w:t>Submit a PDF</w:t></w:r></w:p></w:body></w:document>";
    const zip = buildZip([
      { name: "[Content_Types].xml", content: Buffer.from("<Types/>") },
      { name: "word/document.xml", content: Buffer.from(xml), deflate: true },
    ]);
    const text = officeDocumentText(zip);
    expect(text).toContain("Lab 4 spec");
    expect(text).toContain("Submit a PDF");
    expect(text).not.toContain("<w:t>");
  });

  it("pulls shared strings out of an XLSX", () => {
    const xml = "<sst><si><t>Week 1</t></si><si><t>Points</t></si></sst>";
    const zip = buildZip([
      { name: "xl/workbook.xml", content: Buffer.from("<workbook/>") },
      { name: "xl/sharedStrings.xml", content: Buffer.from(xml), deflate: true },
    ]);
    const text = officeDocumentText(zip);
    expect(text).toContain("Week 1");
    expect(text).toContain("Points");
  });

  it("reads XLSX cells in sheet and row order, resolving only the strings they use", () => {
    const zip = buildZip([
      worksheet(10, '<row r="4"><c r="A4" t="s"><v>0</v></c></row>'),
      worksheet(
        2,
        '<row r="1"><c r="A1" t="s"><v>2</v></c><c r="B1"/><c t="s" r="C1"><v>0</v></c></row>' +
          '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>95.5</v></c></row>'
      ),
      {
        name: "xl/sharedStrings.xml",
        content: Buffer.from(
          "<sst><si><t>Points</t></si><si/><si><r><t>Lab</t></r>" +
            '<r><t xml:space="preserve"> &amp; quiz</t></r></si><si><t>Unused</t></si></sst>'
        ),
      },
    ]);
    expect(officeDocumentText(zip)).toBe(
      "Sheet 2\nA1=Lab & quiz\tC1=Points\nA2=Lab & quiz\tC2=95.5\n\nSheet 10\nA4=Points"
    );
  });

  it("reads inline strings, zero and cached values without evaluating formulas or filling gaps", () => {
    const zip = buildZip([
      worksheet(
        1,
        '<row r="1"><c r="A1" t="inlineStr"><is><t>Score &#8804; 5</t></is></c>' +
          '<c r="B1" t="n"><v>0</v></c><c r="C1"><f>1+1</f><v>7</v></c>' +
          '<c r="D1"><f>2+3</f></c></row>' +
          '<row r="1048576"><c r="XFD1048576" t="str"><f>F()</f><v>Done</v></c></row>'
      ),
    ]);
    expect(officeDocumentText(zip)).toBe("Sheet 1\nA1=Score ≤ 5\tB1=0\tC1=7\nXFD1048576=Done");
  });

  it("does not substitute unused strings for empty worksheets or invalid references", () => {
    const zip = buildZip([
      { name: "xl/sharedStrings.xml", content: Buffer.from("<sst><si><t>Unused</t></si></sst>") },
      worksheet(1, '<row/><row><c t="s"><v/></c><c t="s"><v>9</v></c></row>'),
    ]);
    expect(officeDocumentText(zip)).toBeNull();
  });

  it("bounds expanded shared strings across sheets and leaves enough text to signal truncation", () => {
    const row = `<row>${'<c t="s"><v>0</v></c>'.repeat(10)}</row>`;
    const zip = buildZip([
      {
        name: "xl/sharedStrings.xml",
        content: Buffer.from(`<sst><si><t>${"x".repeat(30_000)}</t></si></sst>`),
      },
      worksheet(1, row),
      worksheet(2, row),
      worksheet(3, row),
    ]);
    const text = officeDocumentText(zip) ?? "";
    expect(text).toHaveLength(400_001);
    expect(text).not.toContain("Sheet 3");
  });

  it("concatenates PPTX slides in order", () => {
    const slide = (n: number) => `<p:sld><a:t>Slide ${n}</a:t></p:sld>`;
    const zip = buildZip([
      { name: "ppt/slides/slide1.xml", content: Buffer.from(slide(1)) },
      { name: "ppt/slides/slide2.xml", content: Buffer.from(slide(2)) },
    ]);
    const text = officeDocumentText(zip) ?? "";
    expect(text.indexOf("Slide 1")).toBeLessThan(text.indexOf("Slide 2"));
  });

  it("decodes XML entities and collapses whitespace", () => {
    const xml = "<w:t>A &amp; B</w:t>\n\n   <w:t>C&lt;D</w:t>";
    const zip = buildZip([{ name: "word/document.xml", content: Buffer.from(xml) }]);
    const text = officeDocumentText(zip);
    expect(text).toContain("A & B");
    expect(text).toContain("C<D");
    expect(text).not.toMatch(/ {3}/);
  });

  it("returns null for a zip that is not an Office document", () => {
    const zip = buildZip([{ name: "notes.txt", content: Buffer.from("plain") }]);
    expect(officeDocumentText(zip)).toBeNull();
  });

  it("returns null when the document has no readable text", () => {
    const zip = buildZip([{ name: "word/document.xml", content: Buffer.from("<w:body/>") }]);
    expect(officeDocumentText(zip)).toBeNull();
  });
});

/**
 * Issue #380: DEFLATE reaches ~1000:1, so an uncapped inflate let a ~1 MB
 * attachment allocate a gigabyte, and a 50 MB one take the server down.
 */
describe("zip bomb limits", () => {
  // One byte past the budget; deflates to well under a megabyte.
  const bomb = Buffer.alloc(MAX_INFLATED_BYTES + 1, 0x41);

  it("refuses an entry that inflates past the limit even when its header claims it is small", () => {
    const zip = buildZip([{ name: "word/document.xml", content: bomb, deflate: true, declaredSize: 10 }]);
    expect(zip.length).toBeLessThan(1024 * 1024);
    expect(extractZipEntry(zip, "word/document.xml")).toBeNull();
    expect(officeDocumentText(zip)).toBeNull();
  });

  it("refuses an entry whose declared size is over the limit without inflating it", () => {
    const zip = buildZip([{ name: "a.txt", content: Buffer.from("hello"), declaredSize: 100 }]);
    expect(extractZipEntry(zip, "a.txt", 99)).toBeNull();
    expect(extractZipEntry(zip, "a.txt", 100)?.toString()).toBe("hello");
  });

  it("applies the limit to stored entries too", () => {
    const zip = buildZip([{ name: "a.txt", content: Buffer.from("hello") }]);
    expect(extractZipEntry(zip, "a.txt", 4)).toBeNull();
    expect(extractZipEntry(zip, "a.txt", 5)?.toString()).toBe("hello");
  });

  it("charges XLSX strings and sheets to one budget and stops on the first oversized entry", () => {
    const shared = Buffer.from("<sst><si><t>Points</t></si></sst>");
    const first = worksheet(1, '<row><c r="C2" t="s"><v>0</v></c></row>');
    const zip = buildZip([
      { name: "xl/sharedStrings.xml", content: shared },
      first,
      {
        ...worksheet(2, '<row><c r="A1"><v>2</v></c></row>'),
        declaredSize: MAX_INFLATED_BYTES - first.content.length - shared.length + 1,
      },
      worksheet(3, '<row><c r="A1"><v>3</v></c></row>'),
    ]);
    expect(officeDocumentText(zip)).toBe("Sheet 1\nC2=Points");
  });

  it("caps a PPTX's slides together, keeping the text read before the budget ran out", () => {
    const third = Math.ceil(MAX_INFLATED_BYTES / 3) + 1;
    const filler = (n: number) =>
      Buffer.concat([Buffer.from(`<a:t>Slide ${n}</a:t>`), Buffer.alloc(third, 0x20)]);
    const zip = buildZip([
      { name: "ppt/slides/slide1.xml", content: filler(1), deflate: true },
      { name: "ppt/slides/slide2.xml", content: filler(2), deflate: true },
      { name: "ppt/slides/slide3.xml", content: filler(3), deflate: true },
      { name: "ppt/slides/slide4.xml", content: Buffer.from("<a:t>Slide 4</a:t>") },
    ]);
    const text = officeDocumentText(zip) ?? "";
    expect(text).toContain("Slide 1");
    expect(text).toContain("Slide 2");
    expect(text).not.toContain("Slide 3");
    expect(text).not.toContain("Slide 4");
  });
});

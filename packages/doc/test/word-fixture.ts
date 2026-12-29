import { crc32 } from "node:zlib";
import type { Snapshot } from "@mayotray/doc";
import { canonical } from "@mayotray/host";

export function wordFile({ comments, snapshot, body }: { comments?: boolean; snapshot?: Snapshot; body?: string } = {}) {
  const main = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const pkg = "http://schemas.openxmlformats.org/package/2006/relationships";
  const mime = "application/vnd.openxmlformats-officedocument.wordprocessingml";
  const parts: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Override PartName="/word/document.xml" ContentType="${mime}.document.main+xml"/>
      ${comments ? `<Override PartName="/word/comments.xml" ContentType="${mime}.comments+xml"/>` : ""}
      ${snapshot ? `<Override PartName="/word/mayotray.json" ContentType="application/json"/>` : ""}
    </Types>`,
    "_rels/.rels": `<Relationships xmlns="${pkg}">
      <Relationship Id="doc" Type="${rel}/officeDocument" Target="word/document.xml"/>
    </Relationships>`,
    "word/document.xml": `<w:document xmlns:w="${main}"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Review</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Decision</w:t></w:r></w:p>
      ${body ?? `
      <w:p><w:r><w:t>Edited in Word</w:t></w:r>${comments ? `<w:r><w:commentReference w:id="1"/></w:r>` : ""}</w:p>
      `}
    </w:body></w:document>`,
  };
  if (snapshot) parts["word/mayotray.json"] = canonical(snapshot);
  if (comments) {
    parts["word/_rels/document.xml.rels"] = `<Relationships xmlns="${pkg}">
      <Relationship Id="comments" Type="${rel}/comments" Target="comments.xml"/>
    </Relationships>`;
    parts["word/comments.xml"] = `<w:comments xmlns:w="${main}"><w:comment w:id="1" w:author="Reviewer">
      <w:p><w:r><w:t>Needs revision</w:t></w:r></w:p></w:comment></w:comments>`;
  }
  const locals = [], directory = [];
  let offset = 0;
  for (const [path, text] of Object.entries(parts)) {
    const name = Buffer.from(path), data = Buffer.from(text), header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    locals.push(header, name, data);
    directory.push(entry, name);
    offset += header.length + name.length + data.length;
  }
  const central = Buffer.concat(directory), footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(directory.length / 2, 8);
  footer.writeUInt16LE(directory.length / 2, 10);
  footer.writeUInt32LE(central.length, 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, footer]);
}

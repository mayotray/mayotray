import { crc32 } from "node:zlib";

export function storedZip(parts: Record<string, string>) {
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
  const central = Buffer.concat(directory), footer = Buffer.alloc(22), count = directory.length / 2;
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(count, 8);
  footer.writeUInt16LE(count, 10);
  footer.writeUInt32LE(central.length, 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, footer]);
}

export function externalXlsx({ date1904 = false, formulaType = "normal", rows = "", styles = "" } = {}) {
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const pkg = "http://schemas.openxmlformats.org/package/2006/relationships";
  const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  return storedZip({
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Override PartName="/xl/workbook.xml" ContentType="${mime}.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${mime}.worksheet+xml"/>
      ${styles ? `<Override PartName="/xl/styles.xml" ContentType="${mime}.styles+xml"/>` : ""}
    </Types>`,
    "_rels/.rels": `<Relationships xmlns="${pkg}"><Relationship Type="${rel}/officeDocument" Id="book" Target="xl/workbook.xml"/></Relationships>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="${pkg}"><Relationship Type="${rel}/worksheet" Id="tab" Target="worksheets/sheet1.xml"/>
      ${styles ? `<Relationship Id="style" Type="${rel}/styles" Target="styles.xml"/>` : ""}</Relationships>`,
    ...(styles && { "xl/styles.xml": `<styleSheet xmlns="${main}">${styles}</styleSheet>` }),
    "xl/workbook.xml": `<workbook xmlns="${main}" xmlns:r="${rel}">
      <workbookPr date1904="${date1904 ? "1" : "0"}"/><sheets><sheet r:id="tab" sheetId="7" name="External"/></sheets>
    </workbook>`,
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="${main}"><sheetData>${rows || `<row r="1">
      <c r="C1"><f t="${formulaType}">1+2</f></c>
      <c r="A1"><f ca="1">3+4</f><v>99</v></c>
      <c r="B1"><f>3-3</f><v>0</v></c>
    </row>`}</sheetData></worksheet>`,
  });
}

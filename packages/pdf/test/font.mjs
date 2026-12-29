function table(size, ...fields) {
  const bytes = Buffer.alloc(size);
  for (const [offset, value, width = 2] of fields) bytes.writeUIntBE(value, offset, width);
  return bytes;
}

function checksum(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4) sum = (sum + bytes.readUInt32BE(i)) >>> 0;
  return sum;
}

export function mappedFont() {
  const first = 0x20;
  const last = 0x7fff;
  const count = last - first + 1;
  const postscript = Buffer.from("Mapped", "utf16le").swap16();
  const cmap = table(12 + 32 + 2 * count,
    [2, 1], [4, 3], [6, 1], [8, 12, 4],
    [12, 4], [14, 32 + 2 * count], [18, 4],
    [26, last], [28, 0xffff], [32, first], [34, 0xffff], [38, 1], [40, 4]);
  for (let i = 0; i < count; i++) cmap.writeUInt16BE(1, 44 + 2 * i);
  const tables = {
    "OS/2": table(80, [4, 400]),
    cmap,
    glyf: table(32, [0, 1], [6, 500], [8, 700], [10, 2], [14, 0x010101, 3], [19, 500], [21, 0xff06], [25, 700]),
    head: table(56, [0, 65536, 4], [12, 0x5f0f3cf5, 4], [18, 1000], [40, 500], [42, 700]),
    hhea: table(36, [0, 65536, 4], [4, 800], [6, 0xff38], [34, 1]),
    hmtx: table(8, [0, 600]),
    loca: table(8, [4, 16]),
    maxp: table(32, [0, 65536, 4], [4, 2]),
    name: Buffer.concat([table(18, [2, 1], [4, 18], [6, 3], [8, 1], [10, 0x409], [12, 6], [14, postscript.length]),
      postscript, Buffer.alloc(2)]),
    post: table(32, [0, 0x30000, 4]),
  };
  const names = Object.keys(tables);
  const directory = table(12 + 16 * names.length, [0, 65536, 4], [4, names.length]);
  let offset = directory.length;
  names.forEach((name, i) => {
    const bytes = tables[name];
    directory.write(name, 12 + 16 * i, "latin1");
    [checksum(bytes), offset, bytes.length].forEach((value, j) => directory.writeUInt32BE(value, 16 + 16 * i + 4 * j));
    offset += bytes.length;
  });
  return Buffer.concat([directory, ...Object.values(tables)]);
}

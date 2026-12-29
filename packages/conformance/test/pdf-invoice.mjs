import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

const sample = "ł/ż Ω/π Привет";
const recipient = "Łódź — Pracownia Żółta";
const cjk = "請求書中文東京";

function encode(width, height, codec, pixel) {
  const input = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) input.set(pixel(x / 2, y / 2), (y * width + x) * 4);
  }
  return execFileSync("ffmpeg", ["-v", "error", "-f", "rawvideo", "-pixel_format", "rgba",
    "-video_size", `${width}x${height}`, "-i", "pipe:0", "-frames:v", "1", "-threads", "1",
    "-c:v", codec, "-f", "image2pipe", "pipe:1"], { input });
}

function mark(x, y) {
  for (const [center, color] of [[18, [0, 112, 107, 255]], [45, [0, 112, 107, 120]], [72, [241, 123, 76, 255]]]) {
    if ((x - center) ** 2 + (y - 18) ** 2 < 18 ** 2) return color;
  }
  return [0, 0, 0, 0];
}

function panorama(x, y) {
  if (y > 62 + 12 * Math.sin(x / 59)) return [14, 53, 67, 255];
  if (y > 52 + 10 * Math.sin(x / 35 - 1)) return [0, 108, 107, 255];
  if (y > 40 + 13 * Math.cos(x / 28)) return [79, 163, 157, 255];
  if ((x - 397) ** 2 + (y - 36) ** 2 < 25 ** 2) return [242, 113, 62, 255];
  return [251, 223, 181, 255];
}

export function illustratedInvoice() {
  const regular = process.env.MAYOTRAY_PDF_TTF ?? "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
  const fonts = [{ name: "Studio", bytes: readFileSync(regular) }];
  const blocks = [
    { kind: "image", bytes: encode(180, 72, "png", mark), width: 90, height: 36 },
    { kind: "text", text: "Invoice   0418", size: 34, font: "Helvetica-Bold" },
    { kind: "text", text: "Issued 12 January 2026     /     Due 11 February 2026" },
    { kind: "rule" },
    { kind: "text", text: "BILL TO", font: "Helvetica-Bold", size: 9 },
    { kind: "text", text: recipient, size: 18 },
    { kind: "table", headers: ["Service", "Days", "Rate", "Amount"], right: [1, 2, 3], rows: [
      ["Art direction", "3", "€640", "€1,920"], ["Illustration", "6", "€520", "€3,120"],
      ["Type proofs", "2", "€460", "€920"],
    ] },
    { kind: "text", text: "Total due     €5,960", font: "Helvetica-Bold", size: 20, align: "right" },
    { kind: "rule" },
    { kind: "text", text: "PRINT PROOF    /    04", font: "Helvetica-Bold", size: 12 },
    { kind: "image", bytes: encode(1032, 176, "mjpeg", panorama), width: 516, height: 100,
      align: "center", fit: "contain", caption: "Coastal series   /   Colour and type samples" },
    { kind: "text", text: sample, size: 18, align: "center" },
    { kind: "callout", text: "Please include reference 0418 with your transfer. Thank you." },
  ];
  if (process.env.MAYOTRAY_PDF_CJK) {
    fonts.push({ name: "CJK", bytes: readFileSync(process.env.MAYOTRAY_PDF_CJK) });
    blocks.push({ kind: "text", text: cjk, font: "CJK", size: 18 });
  }
  return { kind: "layout", header: "FIELDWORK   /   DESIGN OFFICE", footer: "Accounts receivable   /   January 2026",
    font: "Studio", fonts, blocks };
}

export function verifyInvoice(file, pdf, fonts) {
  const bytes = readFileSync(file);
  const source = bytes.toString("latin1");
  const files = [...source.matchAll(/\/Length (\d+) \/Filter \/FlateDecode \/Length1 (\d+) >>\nstream\n/g)];
  assert.equal(files.length, fonts.length);
  for (const [i, match] of files.entries()) {
    const at = match.index + match[0].length;
    assert.equal(Number(match[2]), fonts[i].bytes.length);
    assert(inflateSync(bytes.subarray(at, at + Number(match[1]))).equals(fonts[i].bytes));
  }
  assert.match(source, /\/Subtype \/Type0 .*\/ToUnicode/);
  assert.match(source, /\/Subtype \/CIDFontType2 .*\/CIDToGIDMap .*\/W \[1 \[/);
  assert.match(source, /\/Filter \/DCTDecode/);
  assert.match(source, /\/SMask \d+ 0 R/);
  const face = fonts[0];
  const inspect = (bytes, text = "A") => pdf.inspect({ kind: "layout", font: face.name,
    fonts: [{ name: face.name, bytes }], blocks: [{ kind: "text", text }] });
  assert.throws(() => inspect(face.bytes, "\u{10ffff}"), {
    code: "Unsupported", details: { reason: "missingGlyph", font: face.name, codePoint: 0x10ffff },
  });
  const damaged = Buffer.from(face.bytes);
  damaged.writeUInt32BE(0xfffffff0, 20);
  assert.throws(() => inspect(damaged), { code: "InvalidRequest", details: { reason: "fontTableBounds" } });
  if (!process.env.MAYOTRAY_PDF_TTF) {
    const widths = pdf.render({ kind: "layout", fonts: [face], font: face.name,
      blocks: [{ kind: "text", size: 48, text: "W".repeat(12) + "\niłżΩπПривет😀" }] });
    const content = Buffer.from(widths.bytes).toString("latin1");
    assert.match(content, /\/W \[1 \[989 278 284 525 764 602 752 635 650 589 615 583 1042 \]\]/);
    assert(content.includes(`<${"0001".repeat(10)}> Tj`));
    assert(content.includes("<00010001> Tj"));
    assert(content.includes("<000D> <D83DDE00>"));
  }
  const extracted = execFileSync("pdftotext", ["-raw", "-enc", "UTF-8", file, "-"]);
  const lines = [recipient, sample, ...(process.env.MAYOTRAY_PDF_CJK ? [cjk] : [])];
  for (const line of lines) assert(extracted.includes(Buffer.from(`\n${line}\n`)), `not byte-exact: ${line}`);
  const prefix = file.slice(0, -4);
  execFileSync("pdftoppm", ["-png", "-r", "144", "-singlefile", file, prefix]);
  const rgb = execFileSync("ffmpeg", ["-v", "error", "-i", `${prefix}.png`, "-threads", "1",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { maxBuffer: 6 * 1024 * 1024 });
  assert.equal(rgb.length, 1224 * 1584 * 3);
  const pixel = (x, y) => rgb.subarray((y * 1224 + x) * 3, (y * 1224 + x + 1) * 3);
  for (const [x, y, expected] of [
    [49, 73, [255, 255, 255]], [66, 90, [0, 112, 107]], [93, 90, [135, 188, 185]],
    [120, 90, [241, 123, 76]], [58, 467, [251, 223, 181]], [282, 541, [14, 53, 67]],
  ]) {
    const actual = pixel(2 * x, 2 * y);
    assert(expected.every((value, i) => Math.abs(value - actual[i]) <= 10), `pixel ${x},${y}: ${[...actual]}`);
  }
  const boxes = execFileSync("pdftotext", ["-bbox", file, "-"], { encoding: "utf8" });
  const words = [...boxes.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]+)</g)];
  for (const word of lines.flatMap(line => line.split(" "))) {
    const bounds = words.find(m => m[5] === word);
    assert(bounds, `missing word ${word}`);
    const [, left, top, right, bottom] = bounds;
    let ink = 0, paper = 0;
    for (let y = Math.floor(2 * top); y < 2 * bottom; y++) {
      for (let x = Math.floor(2 * left); x < 2 * right; x++) {
        const red = pixel(x, y)[0];
        if (red < 90) ink++;
        if (red > 240) paper++;
      }
    }
    assert(ink > 20 && paper > 20, `empty or solid word ${word}: ${ink} ink, ${paper} paper pixels`);
  }
}

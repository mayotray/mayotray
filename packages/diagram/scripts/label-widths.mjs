import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = String.raw`namespace widths

pub fn main() fails { std.sys.IoError } {
    provide { std.sys.Host } {
        let previous: u64 = 1
        for i in 160..0x110000 {
            let .Some(c) = std.text.Char.check(i.to_u32()) else { continue }
            let cells = std.text.char_width(c)
            if cells != previous {
                std.sys.Stdio.write_out("$i $cells\n")?
                previous = cells
            }
        }
        std.sys.Stdio.write_out("1114112 1\n")?
    }
}`;

function ranges() {
  const cwd = mkdtempSync(join(tmpdir(), "diagram-widths-"));
  try {
    writeFileSync(join(cwd, "package.blood"), 'Package { name: "widths" }\n');
    writeFileSync(join(cwd, "main.blood"), source);
    const blood = (...args) => execFileSync("blood", args, { cwd, encoding: "utf8" }).trim();
    if (!blood("--version").startsWith("blood 0.0.29 ")) throw new Error("Expected Blood 0.0.29");
    return blood("run", "main.blood").split("\n").map(line => line.split(" ").map(Number));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const boundaries = ranges();
const scalar = c => `\\u{${c.toString(16)}}`;
function pattern(name, width) {
  let chars = "";
  for (const [i, [start, cells]] of boundaries.entries()) {
    if (cells !== width) continue;
    const end = boundaries[i + 1][0] - 1;
    chars += scalar(start) + (start === end ? "" : "-" + scalar(end));
  }
  return `export const ${name} = /[${chars}]/u;\n`;
}

const table = pattern("zeroWidth", 0) + pattern("wide", 2);
const path = new URL("../src/widths.ts", import.meta.url);
if (process.argv[2] === "--write") writeFileSync(path, table);
else if (readFileSync(path, "utf8") !== table) throw new Error("Regenerate the SVG width table with --write");

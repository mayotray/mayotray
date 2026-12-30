import { bounded, requireValue } from "./interchange.js";

const entities: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&apos;": "'", "&quot;": '"', "&#9;": "\t", "&#10;": "\n", "&#13;": "\r",
};
const escapes = new Map(Object.entries(entities).map(([entity, char]) => [char, entity]));

function valid(text: string) {
  requireValue(!/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(text), "XML character", "InvalidXml");
  return text;
}

export function escape(text: string) {
  return valid(text).replace(/[&<>"'\t\n\r]/g, char => escapes.get(char)!);
}

function decode(text: string) {
  return valid(text.replace(/[\t\n\r]/g, " ").replace(/&(?:[a-z]+;|#(?:\d{1,7}|x[\da-fA-F]{1,6});)?/g, entity => {
    if (Object.hasOwn(entities, entity)) return entities[entity]!;
    requireValue(entity.startsWith("&#"), "XML entity", "InvalidXml");
    const point = Number(entity.slice(2, -1).replace(/^x/, "0x"));
    requireValue(point === 0x9 || point === 0xa || point === 0xd ||
      (point >= 0x20 && point <= 0xd7ff) || (point >= 0xe000 && point <= 0xfffd) ||
      (point >= 0x10000 && point <= 0x10ffff), "XML character reference", "InvalidXml");
    return String.fromCodePoint(point);
  }));
}

export function reader(input: string) {
  const text = valid(bounded(input, "InvalidXml")).replace(/\r\n?/g, "\n");
  let pos = 0;
  function skip() {
    while (pos < text.length && /[ \t\n]/.test(text[pos]!)) pos++;
  }
  function take(literal: string) {
    requireValue(text.startsWith(literal, pos), `expected ${literal}`, "InvalidXml");
    pos += literal.length;
  }
  function has(name: string) {
    return text.startsWith(`<${name}`, pos);
  }
  function tag<const K extends string>(name: string, empty: boolean, ...keys: K[]) {
    take(`<${name}`);
    const attrs = Object.create(null) as Record<K, string>;
    const attribute = /[ \t\n]+([A-Za-z][\w-]*)[ \t\n]*=[ \t\n]*(?:"([^"<]*)"|'([^'<]*)')/y;
    for (let i = 0; i < keys.length; i++) {
      attribute.lastIndex = pos;
      const match = attribute.exec(text);
      const key = match?.[1] as K;
      requireValue(match && keys.includes(key) && !Object.hasOwn(attrs, key), `${name} attribute`, "InvalidXml");
      attrs[key] = decode(match[2] ?? match[3]!);
      pos = attribute.lastIndex;
    }
    skip();
    take(empty ? "/>" : ">");
    skip();
    return attrs;
  }
  function close(name: string) {
    take(`</${name}>`);
    skip();
  }
  if (text.startsWith("<?xml")) take('<?xml version="1.0" encoding="UTF-8"?>');
  skip();
  return { tag, close, has, done: () => requireValue(pos === text.length, "trailing XML", "InvalidXml") };
}

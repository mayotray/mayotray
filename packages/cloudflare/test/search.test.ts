import { HostError } from "@mayotray/host";
import { expect, it } from "vitest";
import { SqliteSearchIndex } from "../src/index.js";
import { nodeSqlite } from "./node-sqlite.js";

it("distinguishes malformed MATCH expressions from search storage failures", () => {
  const { db, backend } = nodeSqlite();
  const index = new SqliteSearchIndex(backend, { projectSearchEvents: () => [] },
    { element: () => null, text: () => null });
  for (const match of ['"unclosed', "foo-bar", "(", "NEAR(foo, bar)", "*", "", "abc\0def"]) {
    expect(() => index.search("board", match)).toThrow(expect.objectContaining({ name: "HostError", code: "InvalidRequest" }));
  }
  expect(index.search("board", '"foo-bar"')).toEqual([]);
  db.exec("DROP TABLE mayotray_search_fts");
  expect(() => index.search("board", "foo")).toThrow(HostError);
  expect(() => index.search("board", "foo")).toThrow(expect.objectContaining({ code: "SearchFailed", cause: expect.any(Error) }));
  db.close();
});

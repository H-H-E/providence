import { describe, expect, it } from "vitest";
import { parseToml, serializeToml, TomlParseError } from "./toml.js";

describe("TOML subset parser", () => {
  it("parses strings, booleans, numbers, tables and arrays of tables", () => {
    const text = [
      "# top comment",
      'name = "Harbor Pack"',
      "enabled = true",
      "count = 42",
      "ratio = 1.5",
      "tags = [\"a\", \"b\"]",
      "",
      "[index]",
      'file = "index.toml"',
      'hash-format = "sha256"',
      "",
      "[[files]]",
      'file = "mods/sodium.pw.toml"',
      'hash = "abc"',
      "metafile = true # inline comment",
      "",
      "[[files]]",
      'file = "mods/lithium.pw.toml"',
      'hash = "def"',
    ].join("\n");

    const parsed = parseToml(text);
    expect(parsed).toEqual({
      name: "Harbor Pack",
      enabled: true,
      count: 42,
      ratio: 1.5,
      tags: ["a", "b"],
      index: { file: "index.toml", "hash-format": "sha256" },
      files: [
        { file: "mods/sodium.pw.toml", hash: "abc", metafile: true },
        { file: "mods/lithium.pw.toml", hash: "def" },
      ],
    });
  });

  it("parses nested tables, literal strings and escape sequences", () => {
    const parsed = parseToml(
      [
        'path = \'C:\\temp\\raw\'',
        'quoted = "say \\"hi\\"\\nnext\\tline"',
        "",
        "[update.modrinth]",
        'mod-id = "AANobbMI"',
        'version = "ver-1"',
      ].join("\n"),
    );
    expect(parsed.path).toBe("C:\\temp\\raw");
    expect(parsed.quoted).toBe('say "hi"\nnext\tline');
    expect(parsed.update).toEqual({ modrinth: { "mod-id": "AANobbMI", version: "ver-1" } });
  });

  it("roundtrips deterministically through the writer", () => {
    const original = {
      name: "Round Trip \"Pack\"",
      author: "Providence Builder",
      version: "1.0.0",
      "pack-format": "packwiz:1.1.0",
      index: { file: "index.toml", "hash-format": "sha256", hash: "abc123" },
      versions: { minecraft: "1.21.1", neoforge: "21.1.269" },
      files: [
        { file: "mods/a.pw.toml", hash: "h1", metafile: true },
        { file: "mods/b.pw.toml", hash: "h2", metafile: true },
      ],
      update: { modrinth: { "mod-id": "proj", version: "ver" } },
      flags: [true, false],
    };
    const text = serializeToml(original);
    expect(text.endsWith("\n")).toBe(true);
    const parsed = parseToml(text);
    expect(parsed).toEqual(original);
    expect(serializeToml(parsed)).toBe(text);
    expect(text).toContain("[[files]]");
    expect(text).toContain("[update.modrinth]");
    expect(text).not.toContain("[update]\n");
  });

  it("escapes special characters when writing", () => {
    const text = serializeToml({ title: 'line1\nline2 "quoted" \\ slash' });
    expect(parseToml(text).title).toBe('line1\nline2 "quoted" \\ slash');
  });

  it("reports line-numbered errors for malformed input", () => {
    const cases: Array<{ text: string; line: number; pattern: RegExp }> = [
      { text: 'name = "unterminated', line: 1, pattern: /Unterminated basic string/ },
      { text: 'name = "ok"\nbroken line', line: 2, pattern: /Expected 'key = value'/ },
      { text: "flag = maybe", line: 1, pattern: /Unsupported or invalid value/ },
      { text: '[table\nfile = "x"', line: 1, pattern: /Malformed table header/ },
      { text: 'a = "x"\na = "y"', line: 2, pattern: /Duplicate key/ },
      { text: "x = { a = 1 }", line: 1, pattern: /Inline tables are not supported/ },
      { text: 'a = 1\na = 2', line: 2, pattern: /Duplicate key/ },
    ];
    for (const item of cases) {
      let caught: unknown;
      try {
        parseToml(item.text);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TomlParseError);
      expect(caught instanceof Error ? caught.message : "").toMatch(item.pattern);
      expect((caught as TomlParseError).line).toBe(item.line);
    }
  });
});

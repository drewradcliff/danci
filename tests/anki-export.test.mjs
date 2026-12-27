import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Resolve the app's TypeScript alias in Node's built-in test runner.
registerHooks({
  resolve(specifier, context, next) {
    return specifier.startsWith("@/")
      ? next(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context)
      : next(specifier, context);
  },
});

const { serializeAnkiTsv } = await import("../lib/anki-export.ts");
const { fetchFlashcards } = await import("../lib/client-api.ts");
const { toFlashcardItems } = await import("../lib/guest-storage.ts");

function card(term, content = null) {
  return { id: `id-${term}`, term, lookupHistoryId: null, createdAt: "2026-01-01T00:00:00Z", content };
}

test("UTF-8 TSV quotes both fields and escapes saved text without losing line breaks", () => {
  const tsv = serializeAnkiTsv([card('#A & "B"', {
    structured: {
      word: '#A & "B"',
      meaning: '<script>"x"</script> &amp;\r\n第二行',
      examples: ["一\t二", "🙂\r三", "[sound:test.mp3]"],
    },
    phraseInput: 'It’s "here".\n#deck:Other',
    resultPreview: "preview only",
  })]);
  assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(tsv)), [
    "#separator:Tab",
    "#html:true",
    "#notetype:Basic",
    "#deck:Danci",
    "#columns:Front\tBack",
    '"#a &amp; ""b"""\t"<b>#A &amp; ""B""</b><br><br>' +
      '&lt;script&gt;""x""&lt;/script&gt; &amp;amp;<br>第二行<br><br>' +
      '<b>Context</b><br>It’s ""here"".<br>#deck:Other<br><br>' +
      '<b>Examples</b><br>一&#9;二<br>🙂<br>三<br>&#91;sound:test.mp3]"',
    "",
  ].join("\n"));
});

test("first saved spelling wins and only the normalized word controls the Front", () => {
  const newest = card("Café  Noir", { fallbackText: "first" });
  const cards = [newest, card("  CAFE\u0301\tnoir ", { fallbackText: "second" })];
  const tsv = serializeAnkiTsv(cards);
  assert.equal(tsv, serializeAnkiTsv([newest]));
  assert.equal(tsv, serializeAnkiTsv(cards));
  assert.ok(tsv.endsWith('"café noir"\t"<b>Café  Noir</b><br><br>first"\n'));
});

test("no empty file or blank Front, and words without linked lookups survive", () => {
  assert.equal(serializeAnkiTsv([]), null);
  assert.equal(serializeAnkiTsv([card("  \t")]), null);
  assert.ok(serializeAnkiTsv([card(""), card("Solo")]).endsWith('"solo"\t"<b>Solo</b>"\n'));
});

test("guest export joins only saved history and preserves fallback examples", () => {
  const items = toFlashcardItems({
    version: 1,
    history: [
      { id: "other", phraseInput: "unsaved" },
      {
        id: "saved", targetText: "Run", phraseInput: "Run now.",
        result: { fallbackText: "Move quickly", definition: { examples: ["Run home."] } },
      },
    ],
    flashcards: [{ ...card("Run"), lookupHistoryId: "saved" }],
  });
  const tsv = serializeAnkiTsv(items);
  assert.match(tsv, /Move quickly.*Run now\..*Run home\./);
  assert.doesNotMatch(tsv, /unsaved/);
});

test("account GET returns all saved cards beyond a history page, including long and legacy content", async (t) => {
  const long = "漢字".repeat(20_000);
  const items = Array.from({ length: 45 }, (_, i) => card(`Word ${i}`));
  items[0].content = { resultPreview: "only a preview" };
  items[44].content = { definition: { meaning: long, examples: ["last example"] } };
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ items }));
  const tsv = serializeAnkiTsv((await fetchFlashcards()).items);
  assert.deepEqual(request.mock.calls.map(call => call.arguments), [["/api/flashcards", undefined]]);
  assert.equal(tsv.trimEnd().split("\n").length, 5 + items.length);
  assert.ok(tsv.includes("only a preview"));
  assert.ok(tsv.includes(long));
  assert.ok(tsv.endsWith('last example"\n'));
});

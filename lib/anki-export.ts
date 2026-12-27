import type { FlashcardItem } from "@/lib/client-api";
import { normalizeTerm } from "@/lib/history";

const headers = [
  "#separator:Tab",
  "#html:true",
  "#notetype:Basic",
  "#deck:Danci",
  "#columns:Front\tBack",
];

// Only insert saved text in HTML text nodes. Keep Anki media tags literal too.
function html(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "&#91;")
    .replace(/\t/g, "&#9;")
    .replace(/\r\n?|\n/g, "<br>");
}

function back({ term, content }: FlashcardItem) {
  const parts = [`<b>${html(term)}</b>`];
  if (!content) return parts[0];

  const { structured, fallbackText, definition, resultPreview, phraseInput } = content;
  const word = structured?.word || content.word;
  if (word && word !== term) parts.push(html(word));

  const meaning = structured?.meaning || fallbackText || definition?.meaning || resultPreview;
  if (meaning) parts.push(html(meaning));
  if (phraseInput) parts.push(`<b>Context</b><br>${html(phraseInput)}`);

  const examples = structured?.examples?.length ? structured.examples : definition?.examples;
  if (examples?.length) {
    parts.push(`<b>Examples</b><br>${examples.map(html).join("<br>")}`);
  }
  return parts.join("<br><br>");
}

function quote(field: string) {
  return `"${field.replace(/"/g, '""')}"`;
}

export function serializeAnkiTsv(cards: readonly FlashcardItem[]): string | null {
  const rows: string[] = [];
  const seen = new Set<string>();
  // Both saved-card sources return newest first. Keep the first occurrence.
  for (const card of cards) {
    const front = normalizeTerm(card.term).normalize("NFC");
    if (!front || seen.has(front)) continue;
    seen.add(front);
    rows.push(`${quote(html(front))}\t${quote(back(card))}`);
  }

  return rows.length ? [...headers, ...rows, ""].join("\n") : null;
}

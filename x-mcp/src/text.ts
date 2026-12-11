// Counts characters the way X does (twitter-text v3 rules, simplified):
// most Latin, Cyrillic and other scripts count 1, CJK and Hangul count 2,
// an emoji counts 2, and every link counts 23 no matter how long it is.

const LINK_LEN = 23;
const ONE_WEIGHT: [number, number][] = [
  [0, 4351],
  [8192, 8205],
  [8208, 8223],
  [8242, 8247],
];

// Common top level domains, so "example.com" counts as a link but "Node.js" does not.
const TLDS =
  "com|org|net|io|dev|ai|co|app|me|uz|kr|ru|cn|uk|de|fr|jp|us|edu|gov|info|biz|xyz|tech|site|online|store|blog|ly|gg|tv|so|sh|to|fm|page|link|live|news|cc|eu|in";
const LINK_RE = new RegExp(
  String.raw`(?:https?:\/\/[^\s]+)|(?:\b(?:[a-z0-9-]+\.)+(?:${TLDS})\b(?:\/[^\s]*)?)`,
  "gi",
);

export function findLinks(text: string): string[] {
  return text.match(LINK_RE) ?? [];
}

const segmenter = typeof Intl !== "undefined" && (Intl as any).Segmenter ? new (Intl as any).Segmenter() : null;
const EMOJI = /\p{Extended_Pictographic}/u;

function weightOfCodePoint(cp: number): number {
  return ONE_WEIGHT.some(([a, b]) => cp >= a && cp <= b) ? 1 : 2;
}

export function weightedLength(text: string): number {
  let n = 0;
  const withoutLinks = text.replace(LINK_RE, () => {
    n += LINK_LEN;
    return "";
  });
  const t = withoutLinks.normalize("NFC");
  if (segmenter) {
    for (const { segment } of segmenter.segment(t) as Iterable<{ segment: string }>) {
      if (EMOJI.test(segment)) n += 2;
      else for (const ch of segment) n += weightOfCodePoint(ch.codePointAt(0)!);
    }
  } else {
    for (const ch of t) n += EMOJI.test(ch) ? 2 : weightOfCodePoint(ch.codePointAt(0)!);
  }
  return n;
}

// Pay per use prices from docs.x.com/x-api/getting-started/pricing (checked Dec 2026).
export const PRICE = { post: 0.015, postWithLink: 0.2 };

export function estimateCost(texts: string[]): number {
  const total = texts.reduce((sum, t) => sum + (findLinks(t).length ? PRICE.postWithLink : PRICE.post), 0);
  return Math.round(total * 1000) / 1000;
}

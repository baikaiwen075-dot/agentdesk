const runs = /[a-z0-9_./:-]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

function* terms(text: string) {
  for (const [run] of normalize(text).matchAll(runs)) {
    if (/^[a-z0-9_./:-]/.test(run)) {
      // Use the same boundaries as unicode61, including inside identifiers and filenames.
      const words = run.match(/[a-z0-9]+/g);
      if (words) yield { words, singles: [] };
    } else {
      const singles = [...run];
      const words = singles.slice(1).map((c, i) => singles[i]! + c);
      yield { words, singles };
    }
  }
}

export function tokenizeForFts5(input: string): string {
  const tokens: string[] = [];
  for (const { words, singles } of terms(input)) {
    if (words.length) tokens.push(words.join(' '));
    if (singles.length) tokens.push(singles.join(' '));
  }
  return tokens.join(' ');
}

// Keep consecutive bigrams in one phrase for substring searches. For free-form
// prompts, rank on individual bigrams without matching every common single Han character.
export function buildFts5MatchQuery(query: string, mode: 'strict' | 'or' = 'strict'): string | undefined {
  const phrases = new Set<string>();
  // Bound both expression depth and individual phrase size for arbitrarily long prompts.
  for (const { words, singles } of terms(query.slice(0, 16_000))) {
    const tokens = words.length ? words : singles;
    for (const token of mode === 'or' ? tokens : [tokens.join(' ')]) {
      phrases.add('"' + token + '"');
      if (phrases.size === 128) break;
    }
    if (phrases.size === 128) break;
  }
  return phrases.size ? [...phrases].join(mode === 'or' ? ' OR ' : ' AND ') : undefined;
}

export function buildMemorySnippet(content: string, query = '', maxLength = 200): string {
  if (maxLength <= 0) return '';
  if (content.length <= maxLength) return content;
  const normalized = normalize(content);
  let first = -1;
  for (const { words, singles } of terms(query.slice(0, 1024))) {
    for (const token of words.length ? words : singles) {
      const index = normalized.indexOf(token);
      if (index >= 0 && (first < 0 || index < first)) first = index;
    }
  }
  const start = Math.max(0, Math.min(first - Math.floor(maxLength / 3), content.length - maxLength));
  const end = start + maxLength;
  const left = start ? '…' : '', right = end < content.length ? '…' : '';
  return (left + content.slice(start + left.length, end - right.length) + right).slice(0, maxLength);
}

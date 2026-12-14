// What staff decisions teach the spam filter (src/filter.js). Marking a conversation as spam stores its messages as
// examples; a later message from ANY sender that is a near-copy is spam on its own, and one that is only similar
// counts as one signal. Restoring a conversation removes the example that caught it and remembers the message as
// wanted. Only staff decisions are learned, never the AI's own guesses, so a mistake cannot reinforce itself.
//
// An example is a short sample plus its set of content words with numbers, links and names of days removed, so the
// same script with another phone number, price or first name still matches.
import { randomBytes } from 'node:crypto';

const MAX_EXAMPLES = 400;
const MIN_WORDS = 5;          // shorter texts ("yes", "call me") are too generic to learn from
const STRONG = 0.75;
const SIMILAR = 0.5;
const STOP = new Set('the and for are but not you your yours with this that have has had from they will would could should can what when where which who how why does did was were its our ours out all any about into than then them there their been being also just more some such only over very here hello good morning afternoon evening thanks thank please let get got one now today'.split(' '));

/** Content words of a message: lower case, links / numbers / punctuation dropped, simple plurals folded. */
export function contentWords(text) {
  const plain = String(text || '').normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(/[’']/g, '');
  return [...new Set((plain.match(/[a-z]{3,}/g) || []).filter((w) => !STOP.has(w)).map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)))];
}

/** Share of words two messages have in common (Dice), 0..1. */
export function similarity(a, b) {
  if (!a.length || !b.length) return 0;
  const set = new Set(a);
  const shared = b.filter((w) => set.has(w)).length;
  return (2 * shared) / (a.length + b.length);
}

const entry = (raw) => (raw && typeof raw === 'object' && Array.isArray(raw.words) && raw.words.length >= MIN_WORDS
  ? { id: String(raw.id || randomBytes(6).toString('hex')).slice(0, 24), sample: String(raw.sample || '').slice(0, 300), words: raw.words.map(String).slice(0, 80), key: String(raw.key || '').slice(0, 200), at: Number(raw.at) || 0, hits: Number(raw.hits) || 0 }
  : null);

export function cleanLearned(raw = {}) {
  const list = (v) => (Array.isArray(v) ? v : []).map(entry).filter(Boolean).slice(-MAX_EXAMPLES);
  return { spam: list(raw && raw.spam), ham: list(raw && raw.ham) };
}

/** Stores messages as 'spam' or 'ham' (wanted) examples; near-duplicates of an existing example are skipped. */
export function learnFrom(learned, type, texts, { key = '', now = Date.now() } = {}) {
  let added = 0;
  for (const text of texts) {
    const words = contentWords(text).slice(0, 80);
    if (words.length < MIN_WORDS || learned[type].some((x) => similarity(x.words, words) >= 0.9)) continue;
    learned[type].push({ id: randomBytes(6).toString('hex'), sample: String(text).replace(/\s+/g, ' ').trim().slice(0, 300), words, key, at: now, hits: 0 });
    added += 1;
  }
  if (learned[type].length > MAX_EXAMPLES) learned[type].splice(0, learned[type].length - MAX_EXAMPLES);
  return added;
}

/** A restore: the examples that came from this conversation, the one that caught it, and near-copies of its text go. */
export function unlearn(learned, { key = '', id = '', texts = [] }) {
  const sets = texts.map(contentWords);
  learned.spam = learned.spam.filter((x) => !(key && x.key === key) && x.id !== id && !sets.some((w) => similarity(x.words, w) >= STRONG));
}

/** Best example for a message: { type: 'ham' } | { type: 'spam', id, score, strong } | null. Counts the hit. */
export function matchLearned(learned, text) {
  if (!learned) return null;
  const words = contentWords(text);
  if (words.length < MIN_WORDS) return null;
  const best = (list) => list.reduce((top, x) => { const score = similarity(x.words, words); return score > (top ? top.score : 0) ? { x, score } : top; }, null);
  const spam = best(learned.spam);
  const ham = best(learned.ham);
  if (ham && ham.score >= STRONG && ham.score >= (spam ? spam.score : 0)) return { type: 'ham', id: ham.x.id, score: ham.score };
  if (!spam || spam.score < SIMILAR) return null;
  if (spam.score >= STRONG) spam.x.hits = (spam.x.hits || 0) + 1;
  return { type: 'spam', id: spam.x.id, score: spam.score, strong: spam.score >= STRONG };
}

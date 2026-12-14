// Numbers that must never be kept in transcripts or action history: Social Security numbers and payment cards.
const SSN = /\b(?!000|666|9\d\d)\d{3}[- ](?!00)\d{2}[- ](?!0000)\d{4}\b/g;
const CARD = /\b(?:\d[ -]?){12,18}\d\b/g;

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Masks them in a string, or in every string inside an object / array. */
export function maskSensitive(value) {
  if (typeof value === 'string') {
    return value.replace(SSN, '***-**-****').replace(CARD, (m) => { const d = m.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && luhn(d) ? `**** ${d.slice(-4)}` : m; });
  }
  if (Array.isArray(value)) return value.map(maskSensitive);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskSensitive(v)]));
  return value;
}

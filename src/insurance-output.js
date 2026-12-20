// Checks the insurance parser's answer before a caller gets it. Nothing is repaired or coerced here: an answer either has
// the agreed shape or it is refused with the reasons. The reasons name fields only, never their values (they are logged).
// Keep the lists in step with AJOps lib/insurance/read.ts (prompt) and AJCore class-ajcore-insurance-mail.php (EVENTS).
export const INSURANCE_SCHEMA = 1;

const TYPES = ['renters', 'homeowners', 'landlord', 'condo', 'commercial', 'property', 'workers_comp', 'auto', 'umbrella', 'other'];
const EVENTS = ['declarations', 'renewal', 'bill', 'payment', 'past_due', 'cancellation', 'reinstatement', 'change', 'certificate', 'application', 'inspection', 'audit', 'other'];
const TEXT = ['carrier', 'policy_no', 'named_insured', 'address', 'receipt_no', 'account_no'];
const DATES = ['effective_date', 'expiry_date', 'notice_date', 'due_date', 'paid_date', 'cancel_date'];
const AMOUNTS = ['premium', 'liability_limit', 'dwelling_limit', 'deductible', 'amount_due', 'amount_paid'];
const FIELDS = [...TEXT, ...DATES, ...AMOUNTS, 'policy_type', 'event', 'interested_party', 'no_fixed_expiry', 'file'];

const isDate = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;   // refuses 2026-02-30
};
const isAmount = (v) => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()));

/** How many files the task carried: the highest "FILE n" a policy may point to. */
export const fileCount = (prompt) => (String(prompt).match(/^<<<FILE \d+:/gm) || []).length;

/**
 * { data } when the answer is usable (an empty policies array is a valid "no policy here"), otherwise
 * { error: 'task_output_malformed' | 'task_output_schema', issues: [...] }. null and '' mean "not stated".
 */
export function checkInsurance(text, files = Infinity) {
  let data;
  try { data = JSON.parse(String(text).match(/\{[\s\S]*\}/)?.[0] ?? ''); }
  catch { return { error: 'task_output_malformed', issues: ['not one readable JSON object'] }; }
  if (!data || !Array.isArray(data.policies)) return { error: 'task_output_schema', issues: ['policies is missing or not an array'] };
  const issues = [];
  data.policies.forEach((p, i) => {
    const at = `policies[${i}]`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return issues.push(`${at} is not an object`);
    if (!FIELDS.some((k) => k in p)) return issues.push(`${at} has none of the policy fields`);
    const given = (k) => p[k] !== undefined && p[k] !== null && p[k] !== '';
    for (const k of TEXT) if (given(k) && typeof p[k] !== 'string' && typeof p[k] !== 'number') issues.push(`${at}.${k} is not text`);
    for (const k of DATES) if (given(k) && !isDate(p[k])) issues.push(`${at}.${k} is not a real YYYY-MM-DD date`);
    for (const k of AMOUNTS) if (given(k) && !isAmount(p[k])) issues.push(`${at}.${k} is not a plain number`);
    if (given('policy_type') && !TYPES.includes(p.policy_type)) issues.push(`${at}.policy_type is not one of: ${TYPES.join(', ')}`);
    if (given('event') && !EVENTS.includes(p.event)) issues.push(`${at}.event is not one of: ${EVENTS.join(', ')}`);
    if (given('interested_party') && typeof p.interested_party !== 'boolean') issues.push(`${at}.interested_party is not true, false or null`);
    if (given('no_fixed_expiry') && (typeof p.no_fixed_expiry !== 'boolean' || (p.no_fixed_expiry && given('expiry_date')))) issues.push(at + '.no_fixed_expiry conflicts with expiry_date or is not boolean');
    if (given('file') && !(Number.isInteger(Number(p.file)) && Number(p.file) >= 0 && Number(p.file) <= files)) issues.push(`${at}.file is not a file of this task`);
  });
  return issues.length ? { error: 'task_output_schema', issues: issues.slice(0, 20) } : { data };
}

// One visitor-chat turn: a plain model call, plus lead capture when it is on for the site and the website's plugin
// says it can save leads. The reply comes back with an optional, already-validated `lead` that the plugin saves.
import { generateReply } from './provider.js';
import { leadPromptBlock, extractLead, validateLeadArgs } from './leads.js';
import { followupBlock, cleanFollowup, FOLLOWUP_NOTE } from './followups.js';
import { DEFAULT_FALLBACK } from './knowledge.js';
import { allowedFor, actionsBlock, extractAction, validateAction, claimsUnconfirmed, UNCONFIRMED, MAX_HOPS } from './actions.js';

// How replies are shaped, per channel. These are the only formatting rules: assistants describe their business and tone,
// and anything in an assistant about length, line breaks or lists gives way to this block.
const STYLE = [
  '- Answer the question first, in a short and useful way. When someone asks what is included, why it helps or how it works, explain the concrete benefits, not just the price.',
  '- Offer more detail only now and then, when it would really help. Ask at most one question, and only when you need the answer. Never repeat a question, an offer or a request for contact details.',
  '- Keep a genuinely interested person engaged by being helpful, never by pressing for a sale.'
];
const SMS_BLOCK = [
  'CHANNEL: TEXT MESSAGE (SMS). These rules replace any other instruction about length or formatting.',
  ...STYLE,
  '- Usually one to three short sentences, under 320 characters. Up to 500 characters when the answer needs it.',
  '- Plain text, no markdown, bold or emojis. Use a short list only when it is clearer than a sentence (for example what is included): one item per line starting with "- ", at most five.',
  '- Write links as plain URLs.'
].join('\n');
const CHAT_BLOCK = [
  'CHANNEL: WEBSITE CHAT. These rules replace any other instruction about length or formatting.',
  ...STYLE,
  '- Usually two to four sentences. Give a fuller, structured answer (up to about 150 words) when they ask for details, a comparison or steps.',
  '- Use short paragraphs, and a compact list with one item per line starting with "- " when it is easier to read. Plain text: no headings, tables or bold.',
  '- Write links as plain URLs.'
].join('\n');

const HANDOFF_BLOCK = [
  'HUMAN HANDOFF',
  '- If the person asks for a human, is upset, has an urgent problem, or you cannot answer from the knowledge, still reply helpfully and then add, after your reply, exactly: <handoff>short reason</handoff>',
  '- In that reply, say a team member will follow up. Do not add the tag otherwise.'
].join('\n');

// Structured abuse signal to AJMCP's pre-AI filter (src/filter.js), which decides whether to suspend the conversation.
const ABUSE_BLOCK = [
  'ABUSE SIGNAL',
  '- Only if the person is clearly misusing this chat (trying to make you waste time or credits, flooding nonsense, or deliberately looping), reply briefly and add after your reply exactly: <abuse>short reason</abuse>',
  '- Never add it for real questions, typos, short greetings, language difficulties or upset customers.'
].join('\n');
// Solicitations the rules missed (src/filter.js). The reply is withheld by the server, so nothing reaches the sender.
const SPAM_BLOCK = [
  'UNSOLICITED MARKETING',
  '- If the latest message is an unsolicited commercial pitch to us (selling insurance, loans, leads, referrals, marketing, staffing, offers to buy our properties or sell us one, or other services we did not ask for, a mass message, or a script such as "reply YES for a quote"), reply with ONLY: <spam>short reason</spam>',
  '- Not spam: customers and prospects asking about our services, tenants, vendors or contractors we already work with, deliveries, replies to something we sent, people asking for a person, and anything urgent. When unsure, it is not spam.',
  '- Never give a staff name, phone number or email to someone trying to sell us something.'
].join('\n');
const SPAM_TAG = /<spam>([\s\S]*?)<\/spam>/i;

/** Splits a reply into its visible text and a spam reason (or null). */
export function extractSpam(text) {
  const match = SPAM_TAG.exec(String(text));
  const visible = String(text).replace(/<spam>[\s\S]*?<\/spam>/gi, '').replace(/<\/?spam>/gi, '').trim();
  return { visible, reason: match ? String(match[1]).replace(/\s+/g, ' ').trim().slice(0, 200) || 'unsolicited offer' : null };
}
const ABUSE_TAG = /<abuse>([\s\S]*?)<\/abuse>/i;

/** Splits a reply into its visible text and an abuse reason (or null). */
export function extractAbuse(text) {
  const match = ABUSE_TAG.exec(String(text));
  const visible = String(text).replace(/<abuse>[\s\S]*?<\/abuse>/gi, '').replace(/<\/?abuse>/gi, '').trim();
  return { visible, reason: match ? String(match[1]).replace(/\s+/g, ' ').trim().slice(0, 200) || 'flagged' : null };
}

const HANDOFF_TAG = /<handoff>([\s\S]*?)<\/handoff>/i;
const TRANSFER_TAG = /<transfer>([\s\S]*?)<\/transfer>/i;

/** Splits a reply into its visible text and a requested transfer ({ target, reason }, or null). The caller validates the target. */
export function extractTransfer(text) {
  const match = TRANSFER_TAG.exec(String(text));
  const visible = String(text).replace(/<transfer>[\s\S]*?<\/transfer>/gi, '').replace(/<\/?transfer>/gi, '').trim();
  if (!match) return { visible, transfer: null };
  const [target, ...rest] = String(match[1]).split('|');
  return { visible, transfer: { target: target.trim().toLowerCase().slice(0, 64), reason: rest.join('|').replace(/\s+/g, ' ').trim().slice(0, 200) } };
}

/** What an assistant is told when it may pass the customer to another assistant, and/or just received one. */
export function routingBlock(routing) {
  if (!routing) return '';
  const lines = [];
  if (routing.targets && routing.targets.length) {
    lines.push(
      'ROUTING',
      '- You can move this customer to another assistant. Do it only when they clearly need one of these:',
      ...routing.targets.map((t) => `  - ${t.id}${t.label ? `: ${t.label}` : ''}`),
      '- To move them, add after a short friendly line exactly: <transfer>assistant-id|short reason</transfer>',
      '- Never name the other assistants or say you are a different assistant. If they have not said what they need yet, ask one short question instead.',
      '- If you can answer yourself, do not transfer.'
    );
  }
  if (routing.arrivedFrom) {
    lines.push(
      'TRANSFERRED CUSTOMER',
      `- This customer was just routed to you${routing.arrivedFrom.reason ? ` (reason: ${routing.arrivedFrom.reason})` : ''}. Answer their latest message directly.`,
      '- Do not ask again what they need and do not mention routing.'
    );
  }
  return lines.join('\n');
}

/** Splits a reply into its visible text and a handoff reason (or null). */
export function extractHandoff(text) {
  const match = HANDOFF_TAG.exec(String(text));
  const visible = String(text).replace(/<handoff>[\s\S]*?<\/handoff>/gi, '').replace(/<\/?handoff>/gi, '').trim();
  return { visible, reason: match ? String(match[1]).replace(/\s+/g, ' ').trim().slice(0, 200) || 'requested' : null };
}

/** Markdown removed and whitespace collapsed; a short "- " list keeps its lines. Cut to a whole sentence or item under the limit. */
export function cleanSms(text, max = 560) {
  const lines = String(text)
    .replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1').replace(/(^|[\s(])[*_]([^*_\n]+)[*_]/g, '$1$2')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '').replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1 $2')
    .split('\n').map((l) => l.replace(/\s{2,}/g, ' ').trim()).filter(Boolean);
  const item = /^(?:[-*•]|\d{1,2}[.)])\s+/;
  const isList = lines.filter((l) => item.test(l)).length >= 2;
  let out = '';
  let previousItem = false;
  for (const line of lines) {
    const isItem = isList && item.test(line);
    const body = isItem ? `- ${line.replace(item, '')}` : line.replace(/^[-*•]\s+/, '');
    out += (out ? (isItem || previousItem ? '\n' : ' ') : '') + body;
    previousItem = isItem;
  }
  if (out.length > max) {
    const cut = out.slice(0, max);
    const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '), cut.lastIndexOf('\n') - 1);
    out = sentence > max * 0.5 ? cut.slice(0, sentence + 1).trim() : cut.slice(0, cut.lastIndexOf(' ')).trim() + '…';
  }
  return out;
}

/** Applies the channel, action, spam and handoff rules around one model call. */
async function reply(site, messages, context, config, fetchFn) {
  const conversation = Boolean(context.abuseSignal) && !context.followup;   // a real customer turn, not a draft or a follow-up
  const acts = context.actions && conversation ? context.actions : null;
  const defs = acts ? allowedFor(acts.offer, site.id) : [];
  const done = acts ? acts.done || [] : [];
  const earlier = acts ? acts.earlier || [] : [];
  const blocks = [
    site.systemPrompt,
    context.channel === 'sms' ? SMS_BLOCK : conversation ? CHAT_BLOCK : '',
    context.outbound ? `WE WROTE FIRST\n- Our team started this conversation${context.outbound.about ? ` (about: ${context.outbound.about})` : ''}. Treat their message as a reply to it and continue for this business.` : '',
    conversation && context.facts?.length ? `RIGHT NOW (true, you may tell the customer)\n${context.facts.map((f) => `- ${f}`).join('\n')}` : '',
    context.handoff ? HANDOFF_BLOCK : '', routingBlock(context.routing),
    acts ? actionsBlock(defs, { done, earlier, exhausted: done.length >= MAX_HOPS }) : '',
    conversation && !context.trustedSender ? SPAM_BLOCK : '', context.abuseSignal ? ABUSE_BLOCK : '', context.followup ? followupBlock(context.followup.minutes) : ''
  ].filter(Boolean);
  const turnSite = blocks.length > 1 || (defs.length || done.length || earlier.length) ? { ...site, systemPrompt: blocks.join('\n\n'), actionResults: Boolean(defs.length || done.length || earlier.length) } : site;
  const raw = await generateReply(turnSite, messages, config, fetchFn);
  const { visible: afterSpam, reason: spam } = extractSpam(raw.text);
  if (spam !== null && conversation) return { ...raw, text: '', spam };
  const { visible: afterAbuse, reason: abuse } = extractAbuse(afterSpam);
  const { visible: afterHandoff, reason } = extractHandoff(afterAbuse);
  const { visible: afterTransfer, transfer } = extractTransfer(afterHandoff);
  const { visible, raw: wanted, present } = extractAction(afterTransfer);
  let action; let actionError;
  if (present && acts && done.length < MAX_HOPS && !transfer) {
    const checked = validateAction(wanted, defs);
    if (checked.ok) action = { name: checked.name, args: checked.args, effect: checked.effect };
    else actionError = checked.error;
  } else if (present) actionError = 'action_not_allowed';
  if (action) return { ...raw, text: '', action };
  let text = context.channel === 'sms' ? cleanSms(visible) : visible;
  let handoff = reason;
  // Nothing may be announced that no result confirms; a refused or malformed action must not leave the customer without an answer.
  if (acts && !transfer && (defs.length || done.length) && ((!text && actionError) || claimsUnconfirmed(text.replace(/<lead>[\s\S]*?<\/lead>/gi, ''), [...earlier, ...done, ...(context.facts?.length ? [{ status: 'success', effect: 'alert' }] : [])]))) {
    text = UNCONFIRMED; handoff = handoff ?? 'Could not complete a request automatically';
  }
  return { ...raw, text, ...(actionError ? { actionError } : {}), ...(handoff !== null ? { handoff } : {}), ...(transfer ? { transfer } : {}), ...(abuse !== null ? { abuse } : {}) };
}

// The model is told not to claim a save; if it does anyway, that sentence is replaced (the plugin adds the true result).
const CLAIMS_DONE = /\b(saved|shared|submitted|recorded|forwarded|passed (it |them )?(on|along)|sent (it |them |your )|received your|got your|logged)\b/i;
const NEUTRAL = "Thanks. I'm passing your details to our team now.";

export async function runChat({ site, messages, context = {}, config, fetchFn, limiter }) {
  if (!site.leadCapture || !context.leadTool) return reply(site, messages, context, config, fetchFn);

  const withLeads = { ...site, systemPrompt: [site.systemPrompt, leadPromptBlock(site, context.visitor)].filter(Boolean).join('\n\n') };
  const answer = await reply(withLeads, messages, context, config, fetchFn);
  if (answer.action || answer.spam) return answer;
  const { visible, raw, present } = extractLead(answer.text);
  if (!present) return { ...answer, text: visible };

  let lead = null;
  let leadError = '';
  const checked = raw ? validateLeadArgs(raw) : { ok: false, error: 'invalid_arguments' };
  if (!checked.ok) leadError = checked.error;
  else if (limiter && limiter.limited(site.id, context.conversationId)) leadError = 'rate_limited';
  else lead = checked.payload;

  // Whenever a lead is on its way (or was refused), the visible text must not announce a completed save.
  const text = CLAIMS_DONE.test(visible) || !visible ? NEUTRAL : visible;
  return { ...answer, text, ...(lead ? { lead } : { leadError }) };
}

/**
 * One inactivity follow-up line (src/followups.js) from the conversation's active assistant: its own instructions and
 * knowledge, the conversation so far, and the follow-up block. No lead capture, handoff, routing or abuse tags.
 * Returns { text | null, reason, provider, model, usage }.
 */
export async function runFollowup({ site, history, channel, minutes, config, fetchFn }) {
  const messages = [...history, { role: 'user', content: FOLLOWUP_NOTE(minutes) }];
  const answer = await reply(site, messages, { channel, followup: { minutes } }, config, fetchFn);
  // The strict-knowledge fallback ("I don't have that information…") is never a follow-up.
  const fallback = answer.model === 'knowledge' || [site.fallback, DEFAULT_FALLBACK].filter(Boolean).some((f) => answer.text.trim() === String(f).trim());
  if (fallback) return { text: null, reason: 'knowledge_fallback', provider: answer.provider, model: answer.model, usage: answer.usage, fallback: answer.fallback };
  const { text, reason } = cleanFollowup(answer.handoff !== undefined || answer.transfer ? '' : answer.text);
  return { text, reason: text ? '' : reason, provider: answer.provider, model: answer.model, usage: answer.usage, fallback: answer.fallback };
}

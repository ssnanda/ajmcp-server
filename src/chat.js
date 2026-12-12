// One visitor-chat turn: a plain model call, plus lead capture when it is on for the site and the website's plugin
// says it can save leads. The reply comes back with an optional, already-validated `lead` that the plugin saves.
import { generateReply } from './provider.js';
import { leadPromptBlock, extractLead, validateLeadArgs } from './leads.js';
import { followupBlock, cleanFollowup, FOLLOWUP_NOTE } from './followups.js';
import { DEFAULT_FALLBACK } from './knowledge.js';

// Text-message replies: short, plain, no formatting.
const SMS_BLOCK = [
  'CHANNEL: TEXT MESSAGE (SMS)',
  '- You are replying to a text message. Keep it short: usually one or two sentences, under 320 characters.',
  '- Plain text only: no markdown, no bullet lists, no bold, no emojis. Write links as plain URLs.',
  '- Do not ask more than one question.'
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

/** Markdown and formatting removed, whitespace collapsed, cut to a whole sentence under the limit. */
export function cleanSms(text, max = 480) {
  let out = String(text)
    .replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1').replace(/(^|[\s(])[*_]([^*_\n]+)[*_]/g, '$1$2')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '').replace(/^\s*[-*•]\s+/gm, '').replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1 $2')
    .replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (out.length > max) {
    const cut = out.slice(0, max);
    const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
    out = sentence > max * 0.5 ? cut.slice(0, sentence + 1) : cut.slice(0, cut.lastIndexOf(' ')).trim() + '…';
  }
  return out;
}

/** Applies the channel and handoff rules around one model call. */
async function reply(site, messages, context, config, fetchFn) {
  const blocks = [site.systemPrompt, context.channel === 'sms' ? SMS_BLOCK : '', context.handoff ? HANDOFF_BLOCK : '', routingBlock(context.routing), context.abuseSignal ? ABUSE_BLOCK : '', context.followup ? followupBlock(context.followup.minutes) : ''].filter(Boolean);
  const turnSite = blocks.length > 1 ? { ...site, systemPrompt: blocks.join('\n\n') } : site;
  const raw = await generateReply(turnSite, messages, config, fetchFn);
  const { visible: afterAbuse, reason: abuse } = extractAbuse(raw.text);
  const { visible: afterHandoff, reason } = extractHandoff(afterAbuse);
  const { visible, transfer } = extractTransfer(afterHandoff);
  const text = context.channel === 'sms' ? cleanSms(visible) : visible;
  return { ...raw, text, ...(reason !== null ? { handoff: reason } : {}), ...(transfer ? { transfer } : {}), ...(abuse !== null ? { abuse } : {}) };
}

// The model is told not to claim a save; if it does anyway, that sentence is replaced (the plugin adds the true result).
const CLAIMS_DONE = /\b(saved|shared|submitted|recorded|forwarded|passed (it |them )?(on|along)|sent (it |them |your )|received your|got your|logged)\b/i;
const NEUTRAL = "Thanks. I'm passing your details to our team now.";

export async function runChat({ site, messages, context = {}, config, fetchFn, limiter }) {
  if (!site.leadCapture || !context.leadTool) return reply(site, messages, context, config, fetchFn);

  const withLeads = { ...site, systemPrompt: [site.systemPrompt, leadPromptBlock(site, context.visitor)].filter(Boolean).join('\n\n') };
  const answer = await reply(withLeads, messages, context, config, fetchFn);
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

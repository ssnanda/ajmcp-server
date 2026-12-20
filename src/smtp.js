import { MASTER_LABELS } from './master.js';

export const smtpDefaults = {
  username: 'smtp@itspector.com', name: 'NC LLC Agents Inc',
  recipient: 'admin@ncllcagents.com', enabled: false, password: ''
};

export function smtpView(profile = smtpDefaults) {
  const { username, name, recipient, enabled, password } = profile;
  return { username, name, recipient, enabled, passwordSet: Boolean(password) };
}

export function smtpProfile(input, previous = smtpDefaults) {
  const { username, name, recipient, enabled, password } = input || {};
  const address = value => typeof value === 'string' && value.length <= 254 && /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value);
  if (!address(username) || !address(recipient) || typeof enabled !== 'boolean' ||
      typeof name !== 'string' || !name.trim() || name.length > 100 || /[\r\n]/.test(name) ||
      typeof password !== 'string' || password.length > 512) return null;
  const secret = password || (username === previous.username ? previous.password : '');
  if (!secret && enabled) return null;
  return { username, name, recipient, enabled, password: secret };
}

export async function sendSmtp(profile, change) {
  const { default: mailer } = await import('nodemailer');
  const transport = mailer.createTransport({
    host: 'smtp.zoho.com', port: 465, secure: true,
    auth: { user: profile.username, pass: profile.password },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000
  });
  const route = change && change.fallback.map(p => MASTER_LABELS[p]).join(' → ');
  await transport.sendMail({
    from: { name: profile.name, address: profile.username }, to: profile.recipient,
    subject: change ? 'AJMCP failover to ' + MASTER_LABELS[change.provider] : 'AJMCP SMTP test',
    text: change ? [
      MASTER_LABELS[change.from] + ' reached a usage, credit or rate limit.',
      'New primary: ' + MASTER_LABELS[change.provider],
      'Model: ' + (change.model || 'Provider default'),
      'Saved order: ' + route,
      new Date().toISOString()
    ].join('\n') : 'AJMCP sent this test through your Zoho SMTP account.'
  });
}

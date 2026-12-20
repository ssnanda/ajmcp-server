import test from 'node:test';
import assert from 'node:assert/strict';
import { smtpDefaults, smtpProfile, smtpView } from '../src/smtp.js';

test('SMTP does not expose passwords or reuse them for a different username', () => {
  const saved = smtpProfile({ ...smtpDefaults, password: 'example', enabled: true });
  assert.equal(smtpView(saved).passwordSet, true);
  assert.equal('password' in smtpView(saved), false);
  assert.equal(smtpProfile({ ...saved, password: '' }, saved).password, 'example');
  assert.equal(smtpProfile({ ...saved, username: 'other@example.org', password: '' }, saved), null);
});

test('SMTP rejects multiple recipients, header injection and alerts without credentials', () => {
  assert.equal(smtpProfile({ ...smtpDefaults, recipient: 'a@example.org,b@example.org' }), null);
  assert.equal(smtpProfile({ ...smtpDefaults, name: 'Name\r\nBcc: b@example.org' }), null);
  assert.equal(smtpProfile({ ...smtpDefaults, enabled: true }), null);
});

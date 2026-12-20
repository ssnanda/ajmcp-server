import test from 'node:test';
import assert from 'node:assert/strict';
import { ActivityLog } from '../src/activity.js';

test('keeps only known fields and trims long strings', () => {
  const log = new ActivityLog();
  log.add({ t: 'x', route: '/v1/chat', status: 200, message: 'secret text', token: 'abc', error: 'e'.repeat(300) });
  const [e] = log.list();
  assert.equal(e.message, undefined);
  assert.equal(e.token, undefined);
  assert.equal(e.error.length, 120);
});

test('keeps only bounded chat transcript roles and never arbitrary secrets', () => {
  const log = new ActivityLog();
  log.add({ route: '/v1/chat', token: 'secret', transcript: [
    { role: 'system', content: 'hidden instructions' },
    { role: 'user', content: 'What are your hours?' },
    { role: 'assistant', content: 'Nine to five.' },
    { role: 'user', content: 'x'.repeat(5000) }
  ] });
  const [entry] = log.list();
  assert.equal(entry.token, undefined);
  assert.deepEqual(entry.transcript.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(entry.transcript[2].content.length, 4000);
});

test('newest first, capped, and problems filter', () => {
  const log = new ActivityLog(3);
  for (let i = 1; i <= 5; i += 1) log.add({ route: '/r' + i, status: i === 4 ? 401 : 200 });
  assert.deepEqual(log.list().map((e) => e.route), ['/r5', '/r4', '/r3']);
  assert.deepEqual(log.list({ problemsOnly: true }).map((e) => e.route), ['/r4']);
  assert.equal(log.list({ limit: 1 }).length, 1);
});

test('clear empties the list', () => {
  const log = new ActivityLog();
  log.add({ route: '/v1/chat', status: 200 });
  log.clear();
  assert.equal(log.list().length, 0);
});

test('workload tracks overlapping requests independently of history and quiet polls', () => {
  const log = new ActivityLog();
  const poll = log.start({ route: '/v1/followups/due' }, {});
  const insurance = log.start({ route: '/v1/assistant' }, { purpose: 'insurance', subject: 'private' });
  const chat = log.start({ route: '/v1/chat' }, {});
  log.clear();
  assert.deepEqual(log.workload(insurance.start + 4000), {
    count: 2, elapsed: 4000, purpose: 'insurance', route: '/v1/assistant'
  });
  log.end(insurance);
  assert.equal(log.workload().route, '/v1/chat');
  log.end(chat);
  const idle = log.idleSince;
  log.end(poll);
  log.end(log.start({ route: '/v1/filter/check' }, {}));
  assert.equal(log.workload().count, 0);
  assert.equal(log.workload(idle + 240000).elapsed, 240000);
});

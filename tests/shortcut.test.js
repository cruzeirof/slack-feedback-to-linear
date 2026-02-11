import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { __testables } from '../api/slack/shortcut.js';

const { verifySlackRequest, parseSlackPayload, withTimeout } = __testables;

test('verifySlackRequest accepts valid signature', () => {
  const secret = 'test_secret';
  const body = 'payload=test';
  const timestamp = 1710000000;
  const sigBasestring = `v0:${timestamp}:${body}`;
  const signature = 'v0=' + crypto
    .createHmac('sha256', secret)
    .update(sigBasestring)
    .digest('hex');

  const req = {
    headers: {
      'x-slack-request-timestamp': String(timestamp),
      'x-slack-signature': signature
    }
  };

  const ok = verifySlackRequest(req, body, { secret, nowMs: timestamp * 1000 });
  assert.equal(ok, true);
});

test('verifySlackRequest rejects stale timestamp', () => {
  const secret = 'test_secret';
  const body = 'payload=test';
  const timestamp = 1710000000;
  const sigBasestring = `v0:${timestamp}:${body}`;
  const signature = 'v0=' + crypto
    .createHmac('sha256', secret)
    .update(sigBasestring)
    .digest('hex');

  const req = {
    headers: {
      'x-slack-request-timestamp': String(timestamp),
      'x-slack-signature': signature
    }
  };

  const ok = verifySlackRequest(req, body, { secret, nowMs: (timestamp + 1000) * 1000 });
  assert.equal(ok, false);
});

test('verifySlackRequest rejects missing signature', () => {
  const req = { headers: { 'x-slack-request-timestamp': '1710000000' } };
  const ok = verifySlackRequest(req, 'payload=test', { secret: 'secret', nowMs: 1710000000 * 1000 });
  assert.equal(ok, false);
});

test('parseSlackPayload parses urlencoded payload', () => {
  const payload = { type: 'shortcut', callback_id: 'send_to_linear' };
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const parsed = parseSlackPayload(raw, 'application/x-www-form-urlencoded');
  assert.deepEqual(parsed, payload);
});

test('parseSlackPayload parses json payload', () => {
  const payload = { type: 'message_action', user: { id: 'U1' } };
  const raw = JSON.stringify(payload);
  const parsed = parseSlackPayload(raw, 'application/json');
  assert.deepEqual(parsed, payload);
});

test('parseSlackPayload throws on invalid json', () => {
  assert.throws(() => parseSlackPayload('{"bad"', 'application/json'));
});

test('withTimeout resolves before timeout', async () => {
  const result = await withTimeout(Promise.resolve('ok'), 50, 'fast');
  assert.equal(result, 'ok');
});

test('withTimeout rejects on timeout', async () => {
  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 10, 'hang'),
    /timed out/i
  );
});

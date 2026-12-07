import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freeFromEnv, trimMessages, VisitorCounts, FreeDesk, freeError, utcDay, FREE_TOKEN_NAME } from '../src/free.ts';

const DAY1 = Date.parse('2026-11-16T10:00:00Z');
const DAY2 = Date.parse('2026-11-17T00:00:01Z');
const cfg = { maxMessages: 4, maxChars: 100 };

test('freeFromEnv: off without FREE_MODELS, defaults, range checks', () => {
  assert.equal(freeFromEnv({}), undefined);
  assert.equal(freeFromEnv({ FREE_MODELS: ' , ' }), undefined);
  assert.deepEqual(freeFromEnv({ FREE_MODELS: 'a, b' }), { models: ['a', 'b'], perDay: 20, budget: 1, maxTokens: 1000, maxMessages: 12, maxChars: 12000 });
  assert.equal(freeFromEnv({ FREE_MODELS: 'a', FREE_BUDGET: '0.5', FREE_PER_DAY: '5' })!.budget, 0.5);
  assert.throws(() => freeFromEnv({ FREE_MODELS: 'a', FREE_BUDGET: '1000' }), /out of range/);
  assert.throws(() => freeFromEnv({ FREE_MODELS: 'a', FREE_PER_DAY: 'x' }), /out of range/);
});

test('trimMessages: text only, last is the visitor, long chats lose their oldest turns', () => {
  const u = (content: string) => ({ role: 'user', content });
  const a = (content: string) => ({ role: 'assistant', content });
  assert.equal(trimMessages([], cfg), 'No message.');
  assert.equal(trimMessages('x', cfg), 'No message.');
  assert.match(trimMessages([{ role: 'user', content: [{ type: 'image_url' }] }], cfg) as string, /Images/);
  assert.equal(trimMessages([u('hi'), a('hello')], cfg), 'No message.');
  assert.equal(trimMessages([u('   ')], cfg), 'No message.');
  assert.match(trimMessages([u('x'.repeat(51))], cfg) as string, /too long/);
  assert.equal(trimMessages([{ role: 'tool', content: 'x' }, u('hi')], cfg), 'Unknown message role.');
  assert.equal(trimMessages([u('a'), { role: 'system', content: 's' }, u('b')], cfg), 'Instructions go first.');
  // 6 turns, max 4 messages: oldest go, and what is left starts with the visitor
  const long = [u('1'), a('2'), u('3'), a('4'), u('5'), a('6'), u('7')];
  assert.deepEqual((trimMessages(long, cfg) as any[]).map((m) => m.content), ['5', '6', '7']);
  // the system message stays, and counts toward the size
  const sys = [{ role: 'system', content: 'be brief' }, u('x'.repeat(40)), a('y'.repeat(40)), u('z'.repeat(30))];
  assert.deepEqual((trimMessages(sys, cfg) as any[]).map((m) => m.role), ['system', 'user']);
});

test('VisitorCounts: per visitor per UTC day, refund, new day forgives', () => {
  const v = new VisitorCounts(2);
  assert.equal(v.left('1.1.1.1', DAY1), 2);
  assert.ok(v.take('1.1.1.1', DAY1));
  assert.ok(v.take('1.1.1.1', DAY1));
  assert.equal(v.take('1.1.1.1', DAY1), false);
  assert.equal(v.left('1.1.1.1', DAY1), 0);
  assert.equal(v.left('2.2.2.2', DAY1), 2, 'another visitor has their own count');
  v.refund('1.1.1.1', DAY1);
  assert.equal(v.left('1.1.1.1', DAY1), 1);
  assert.equal(v.left('1.1.1.1', DAY2), 2);
});

function fakeShop() {
  const calls: string[] = [];
  return {
    calls,
    async freeToken(name: string, models: string[]) { calls.push(`token ${name} ${models.join(',')}`); return { id: 9, key: 'sk-free' }; },
    async resetFreeToken(id: number, budget: number) { calls.push(`reset ${id} ${budget}`); await new Promise((r) => setTimeout(r, 5)); return { status: 1 }; },
  };
}

test('FreeDesk: token once, reset once per UTC day even with concurrent first messages, day saved', async () => {
  const shop = fakeShop();
  const state: { day?: string } = {};
  const logs: string[] = [];
  let saves = 0;
  const desk = new FreeDesk(freeFromEnv({ FREE_MODELS: 'cheap', FREE_BUDGET: '1' })!, shop, () => state, () => saves++, (m) => logs.push(m));
  const keys = await Promise.all([desk.ready(DAY1), desk.ready(DAY1), desk.ready(DAY1)]);
  assert.deepEqual(keys, ['sk-free', 'sk-free', 'sk-free']);
  assert.deepEqual(shop.calls, [`token ${FREE_TOKEN_NAME} cheap`, 'reset 9 1']);
  assert.equal(state.day, '2026-11-16');
  assert.equal(saves, 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /new day 2026-11-16, budget 1/);
  await desk.ready(DAY2);
  assert.deepEqual(shop.calls.slice(2), ['reset 9 1']);
  // a restart the same day: the saved day means no second budget
  const again = new FreeDesk(desk.cfg, shop, () => state, () => saves++, (m) => logs.push(m));
  await again.ready(DAY2 + 3600_000);
  assert.deepEqual(shop.calls.slice(3), [`token ${FREE_TOKEN_NAME} cheap`]);
});

test('FreeDesk: a failing reset is retried on the next message, spent day is per day', async () => {
  const shop = fakeShop();
  let fail = true;
  shop.resetFreeToken = async () => { if (fail) throw new Error('new-api down'); return { status: 1 }; };
  const state: { day?: string } = {};
  const desk = new FreeDesk(freeFromEnv({ FREE_MODELS: 'cheap' })!, shop, () => state, () => {}, () => {});
  await assert.rejects(desk.ready(DAY1), /down/);
  assert.equal(state.day, undefined);
  fail = false;
  assert.equal(await desk.ready(DAY1), 'sk-free');
  assert.equal(state.day, utcDay(DAY1));
  desk.markSpent(DAY1);
  assert.ok(desk.spent(DAY1));
  assert.equal(desk.spent(DAY2), false);
});

test('freeError: spent budget / exhausted token, missing model, busy, upstream', () => {
  assert.equal(freeError(401, 'Invalid token').kind, 'budget');
  assert.equal(freeError(403, 'token quota is not enough').kind, 'budget');
  assert.equal(freeError(503, '{"error":{"code":"model_not_found"}}').kind, 'model');
  assert.equal(freeError(429, '').kind, 'busy');
  assert.deepEqual([freeError(500, 'boom').status, freeError(500, 'boom').kind], [502, 'upstream']);
});

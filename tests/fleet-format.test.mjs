import assert from 'node:assert/strict';
import test from 'node:test';
import {ago, when} from '../src/fleet/format.mjs';

test('ago rounds minutes, hours and days and keeps the unit boundaries', () => {
  const now = 2_000_000_000_000;
  const minutesAgo = minutes => ago(now - minutes * 60_000, now);
  assert.equal(minutesAgo(-5), '1m ago');
  assert.equal(minutesAgo(1.5), '2m ago');
  assert.equal(minutesAgo(59), '59m ago');
  assert.equal(minutesAgo(60), '1h ago');
  assert.equal(minutesAgo(1439), '24h ago');
  assert.equal(minutesAgo(1440), '1d ago');
});

test('when includes the calendar date only for readings from other days', () => {
  const now = new Date(2026, 11, 2, 0, 10).getTime();
  const sameDay = new Date(2026, 11, 2, 0, 5).getTime();
  const previousDay = new Date(2026, 11, 1, 23, 55).getTime();
  assert.equal(when(sameDay, now, 'en-GB'), '00:05');
  assert.match(when(previousDay, now, 'en-GB'), /1 Dec.*23:55/);
});

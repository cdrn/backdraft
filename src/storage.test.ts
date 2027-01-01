import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { DiskGuard } from './storage.js';

// 100 reserved blocks don't count as space available to the collector.
const space = (percent: number) => ({ blocks: 1100, bfree: 1100 - percent * 10, bavail: 1000 - percent * 10, bsize: 4096 });

test('disk warnings escalate once, block writes at 95%, and resume only below 90%', async () => {
  const messages: string[] = [];
  const guard = new DiskGuard(async text => { messages.push(text); return true; });
  for (const [i, usage] of [84.9, 85, 85, 84, 86, 90, 91, 95, 100, 94, 90, 89, 82, 85].entries()) {
    assert.equal(guard.check(space(usage), i * 60_000), i < 7 || i >= 11, `usage ${usage} at step ${i}`);
    await setImmediate();
  }
  assert.equal(messages.length, 6);
  for (const [i, action] of ['85% warning', '90% warning', 'Collection paused', 'Collection resumed', 'pressure eased', '85% warning'].entries()) {
    assert.ok(messages[i].includes(action), messages[i]);
  }
});

test('a failed alert cannot block a higher warning or defeat the pause; retry is rate limited', async () => {
  const messages: string[] = [];
  const guard = new DiskGuard(async text => { messages.push(text); return false; });
  assert.equal(guard.check(space(85), 0), true);
  await setImmediate();
  assert.equal(guard.check(space(95), 1), false);
  await setImmediate();
  assert.equal(guard.check(space(98), 60000), false);
  assert.equal(messages.length, 2);
  assert.equal(guard.check(space(98), 60001), false);
  assert.equal(messages.length, 3);
  assert.match(messages[2], /Collection paused/);
});

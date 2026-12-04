import { test } from "node:test";
import assert from "node:assert/strict";
import { HostLock, LeaseEndedError, LockWaitAbortedError, SerialQueue } from "../server/host-lock";
import { SharedRead } from "../server/shared-read";
import { nth } from "./harness";

const tick = () => new Promise((r) => setImmediate(r));

test("host lock: exclusive waits for shared leases and keeps later ones out", async () => {
  const lock = new HostLock();
  const order: string[] = [];
  const a = await lock.shared();
  const ex = lock.exclusive(async () => {
    order.push("exclusive");
  });
  const later = lock.shared().then((lease) => {
    order.push("later shared");
    lease.release();
  });
  await tick();
  assert.deepEqual(order, [], "the exclusive run waits for the lease");
  const fork = a.fork();
  a.release();
  await tick();
  assert.deepEqual(order, [], "a fork counts as a lease");
  fork.release();
  await Promise.all([ex, later]);
  assert.deepEqual(order, ["exclusive", "later shared"]);
});

test("host lock: exclusive runs one after another; an aborted wait leaves the queue", async () => {
  const lock = new HostLock();
  const order: string[] = [];
  let release!: () => void;
  const first = lock.exclusive(() => new Promise<void>((r) => (release = r)).then(() => void order.push("first")));
  const second = lock.exclusive(async () => void order.push("second"));
  const controller = new AbortController();
  const waiting = lock.shared(controller.signal);
  controller.abort();
  await assert.rejects(waiting, LockWaitAbortedError);
  await tick();
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first", "second"]);
  const lease = await lock.shared();
  lease.release();
  assert.throws(() => lease.fork(), LeaseEndedError);
});

test("serial queue: one item at a time, in order, failures do not stop it", async () => {
  const queue = new SerialQueue();
  const order: number[] = [];
  const a = queue.run(async () => {
    await tick();
    order.push(1);
    throw new Error("x");
  });
  const b = queue.run(() => void order.push(2));
  await assert.rejects(a);
  await b;
  await queue.idle();
  assert.deepEqual(order, [1, 2]);
});

test("shared read: latest() never joins a read that began before it; reads never overlap", async () => {
  let started = 0;
  let running = 0;
  const releases: Array<() => void> = [];
  const read = new SharedRead(async () => {
    const n = ++started;
    running++;
    assert.equal(running, 1, "reads overlap");
    await new Promise<void>((r) => releases.push(r));
    running--;
    return n;
  });
  const first = read.any();
  const joined = read.any();
  const fresh = read.latest();
  const fresh2 = read.latest();
  assert.equal(started, 1);
  nth(releases, 0)();
  assert.equal(await first, 1);
  assert.equal(await joined, 1);
  await tick();
  assert.equal(started, 2, "the queued read began after the first ended");
  assert.equal(read.busy, true);
  nth(releases, 1)();
  assert.equal(await fresh, 2);
  assert.equal(await fresh2, 2, "asked while queued: shares the queued read");
  await read.settled();
  assert.equal(read.busy, false);
});

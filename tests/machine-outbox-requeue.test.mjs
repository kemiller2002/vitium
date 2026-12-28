// Long outages and deliberate requeueing (owner decision 35). Limits: docs/decisions/VIT-ADR-001, 26 and 27.
import test from "node:test";
import assert from "node:assert/strict";
import * as outboxModule from "../service/machine-outbox.mjs";
import { limits } from "../service/machine-observation.mjs";

const { createOutbox, enqueue, due, drain, applyDeliveryResult, reportingGate, backoffMs, defaultOutboxPolicy } = outboxModule;
const requeue = (...args) => outboxModule.requeue(...args);
const t0 = "2026-12-28T00:00:00.000Z", hour = 3600_000;
const at = ms => new Date(Date.parse(t0) + ms).toISOString();
const event = id => ({ eventId: id, correlation: { causationEventId: null }, finding: { summary: "kept" } });
const by = { actor: "operator-1", reason: "Vitium is back" };
const one = (policy, id = "e-1") => enqueue(createOutbox(policy), event(id), t0);
const rejected = (status = 401, policy) => applyDeliveryResult(one(policy), "e-1", { status }, t0);
const outcomes = outbox => outbox.requeues.map(entry => entry.outcome);

// Delivers at each due time until nothing is pending. Returns the outbox and the send times.
const run = async (outbox, reply, sent = []) => {
  if (outbox.pending.length === 0) return { outbox, sent };
  const now = outbox.pending[0].nextAttemptAt;
  const after = await drain(outbox, async () => reply(Date.parse(now) - Date.parse(t0)), now);
  return run(after, reply, [...sent, Date.parse(now) - Date.parse(t0)]);
};
const outage = ms => elapsed => ({ status: elapsed < ms ? 503 : 201 });

test("default policy: outages of 2 minutes, 1 hour and 23 hours lose nothing and deliver once", async () => {
  for (const ms of [120_000, hour, 23 * hour]) {
    const { outbox } = await run(one(), outage(ms));
    assert.deepEqual([outbox.delivered.length, outbox.deadLetters.length], [1, 0], ms + " ms");
    assert.equal(reportingGate("passed", outbox, { mandatory: true }).reportingGate, "passed");
  }
});

test("default policy: a server that never recovers is tried a bounded number of times within the 24 hours", async () => {
  const { outbox, sent } = await run(one(), () => ({ status: 503 }));
  assert.equal(outbox.deadLetters[0].reason, "retry-exhausted");
  assert.equal(sent.length, defaultOutboxPolicy.maxAttempts, "the attempt limit is what fits in the time limit");
  assert.ok(sent.at(-1) > 23 * hour && sent.at(-1) <= defaultOutboxPolicy.ttlMs);
  const gaps = sent.slice(1).map((ms, i) => ms - sent[i]);
  assert.ok(gaps.every((gap, i) => gap === backoffMs(defaultOutboxPolicy, i + 1, 0) && gap <= defaultOutboxPolicy.maxDelayMs));
  assert.equal(gaps.at(-1), 15 * 60_000);
});

test("requeue gives a dead letter a fresh round with the same envelope, and records who and why", async () => {
  const dead = rejected();
  const back = requeue(dead, "e-1", by, at(hour));
  assert.equal(back.deadLetters.length, 0);
  const [entry] = back.pending;
  assert.deepEqual([entry.attempts, entry.requeues, entry.nextAttemptAt, entry.expiresAt], [0, 1, at(hour), at(25 * hour)]);
  assert.equal(entry.envelope, dead.deadLetters[0].envelope, "same event ID and content, so the server can recognise a repeat");
  assert.deepEqual(back.requeues, [{ eventId: "e-1", outcome: "requeued", ...by, at: at(hour), requeues: 1,
    previous: { attempts: 1, lastError: "http:401", reason: "rejected", at: t0 } }]);
  const pending = reportingGate("passed", back, { mandatory: true });
  assert.deepEqual([pending.reporting, pending.reportingGate, pending.requeues], ["pending", "failed", back.requeues]);
  const { outbox, sent } = await run(back, () => ({ status: 201 }));
  assert.equal(sent.length, 1);
  assert.deepEqual([outbox.pending.length, outbox.deadLetters.length, outbox.delivered.length], [0, 0, 1]);
  assert.equal(reportingGate("passed", outbox, { mandatory: true }).reportingGate, "passed");
  assert.equal(dead.deadLetters.length, 1, "the earlier value is unchanged");
});

test("nothing requeues by itself: enqueueing a dead event again, or draining, never revives it", async () => {
  const dead = rejected();
  assert.equal(enqueue(dead, event("e-1"), at(hour)), dead);
  assert.equal(await drain(dead, async () => assert.fail("must not send"), at(hour)), dead);
});

test("requeue never sends twice: pending, delivered and unknown events are refused", async () => {
  const pending = one();
  const delivered = await drain(pending, async () => ({ status: 201 }), t0);
  const cases = [[pending, "e-1", "refused:already-pending"], [delivered, "e-1", "refused:already-delivered"], [pending, "nope", "refused:not-dead-lettered"]];
  for (const [outbox, id, outcome] of cases) {
    const after = requeue(outbox, id, by, at(1));
    assert.deepEqual(outcomes(after), [outcome]);
    assert.equal(after.pending, outbox.pending);
    assert.equal(after.delivered, outbox.delivered);
    assert.equal(after.deadLetters, outbox.deadLetters);
  }
  const twice = requeue(requeue(rejected(), "e-1", by, at(1)), "e-1", by, at(2));
  assert.deepEqual([twice.pending.length, outcomes(twice)], [1, ["requeued", "refused:already-pending"]]);
  assert.equal(due(twice, at(2)).length, 1);
  assert.equal(reportingGate("passed", delivered, { mandatory: true }).reportingGate, "passed");
  assert.equal(reportingGate("passed", requeue(delivered, "e-1", by, at(1)), { mandatory: true }).reportingGate, "passed", "a refused requeue is no lost report");
});

test("a requeue needs a named person or job and a reason", () => {
  const dead = rejected();
  for (const who of [undefined, null, {}, { actor: "a" }, { actor: " ", reason: "r" }, { actor: "a", reason: "" }, { actor: 1, reason: "r" }]) {
    const after = requeue(dead, "e-1", who, at(1));
    assert.deepEqual(outcomes(after), ["refused:actor-and-reason-required"], JSON.stringify(who));
    assert.equal(after.deadLetters, dead.deadLetters);
    assert.equal(after.pending.length, 0);
  }
});

test("a full outbox refuses the requeue and keeps the dead letter", () => {
  const dead = rejected(401, { capacity: 1 });
  const full = enqueue(dead, event("e-2"), at(1));
  const after = requeue(full, "e-1", by, at(2));
  assert.deepEqual(outcomes(after), ["refused:outbox-full"]);
  assert.equal(after.deadLetters[0].envelope.eventId, "e-1");
  assert.deepEqual(after.pending.map(entry => entry.eventId), ["e-2"]);
});

test("a permanently bad item stops at the requeue limit and is kept with its payload", () => {
  const round = (outbox, i) => applyDeliveryResult(requeue(outbox, "e-1", by, at(i)), "e-1", { status: 422 }, at(i));
  const rounds = Array.from({ length: 20 }, (_, i) => i + 1);
  const spent = rounds.reduce(round, rejected(422));
  const { maxRequeues } = defaultOutboxPolicy;
  assert.equal(outcomes(spent).filter(outcome => outcome === "requeued").length, maxRequeues);
  assert.ok(outcomes(spent).slice(maxRequeues).every(outcome => outcome === "refused:requeue-limit"));
  assert.equal(spent.pending.length, 0);
  assert.equal(spent.deadLetters.length, 1);
  assert.deepEqual([spent.deadLetters[0].requeues, spent.deadLetters[0].envelope.finding.summary], [maxRequeues, "kept"]);
  const gate = reportingGate("passed", spent);
  assert.deepEqual([gate.reporting, gate.deadLetters[0].requeues], ["failed", maxRequeues]);
});

test("every allowed round fits in the time the server still accepts the event", () => {
  const { ttlMs, maxRequeues } = defaultOutboxPolicy;
  assert.ok((maxRequeues + 1) * ttlMs <= limits.maxEventAgeMs);
  assert.throws(() => createOutbox({ maxRequeues: 0 }), TypeError);
  assert.throws(() => createOutbox({ maxRequeues: Infinity }), TypeError);
});

test("requeue records are immutable", () => {
  const back = requeue(rejected(), "e-1", by, at(1));
  assert.throws(() => { back.requeues.push({}); }, TypeError);
  assert.throws(() => { back.requeues[0].actor = "x"; }, TypeError);
  assert.throws(() => { back.requeues[0].previous.attempts = 0; }, TypeError);
});

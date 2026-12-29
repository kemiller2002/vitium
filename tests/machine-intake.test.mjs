import test from "node:test";
import assert from "node:assert/strict";
import { makeMachineIntake, MachineIntakeError } from "../service/machine-intake.mjs";
import { createMachineHttpHandler } from "../service/machine-http.mjs";
import { defineBinding, AuthorizationError } from "../service/machine-auth.mjs";
import { normalizeMachineObservation, groupOccurrences, fingerprint, occurrenceKey, normalizeSignature } from "../service/machine-observation.mjs";
import { createOutbox, enqueue, drain, requeue } from "../service/machine-outbox.mjs";

const now = "2026-10-08T12:00:00.000Z";
const nowSeconds = Date.parse(now) / 1000;
const commitA = "f6a987d3c71ad2f4ced1711528e296a42c51d9f4";
const commitB = "0123456789abcdef0123456789abcdef01234567";
const digest = "f5b265b3274bc9ef0876bc1b0b160bdf1c0c79e26613f18928a7d89df74eead9";
const envelope = (patch = {}) => ({
  schemaVersion: "1.0",
  eventId: "0276f8ac-a673-4d62-85a7-5d2292ef0cdd",
  eventType: "observation.detected",
  source: { system: "praxis", repository: "kemiller2002/summa", installationId: "praxis-ci-1", version: "3.7.2", ...patch.source },
  subject: { workItemId: "WI-0042", commit: commitA, runId: "pipeline-run-123", checkId: "verify-abi", environment: "ci", ...patch.subject },
  finding: {
    category: "test-failure", summary: "Routing contract failed during regression verification",
    expected: "Route matches verified binding", observed: "Binding assertion failed at line 42",
    classification: "untriaged", confidence: "observed", ...patch.finding
  },
  evidence: patch.evidence ?? [{ kind: "test-result", uri: "https://github.com/kemiller2002/summa/actions/runs/123", sha256: digest }],
  correlation: { defectId: null, verificationAttemptId: null, causationEventId: null, ...patch.correlation },
  observedAt: patch.observedAt ?? "2026-10-08T11:59:00Z",
  ...(patch.top || {})
});
const bindings = [
  defineBinding({ subject: "repo:kemiller2002/summa:ref:refs/heads/main", system: "praxis",
    repositories: ["kemiller2002/summa"], environments: ["ci"], eventTypes: ["observation.detected", "verification.failed"] }),
  defineBinding({ subject: "repo:kemiller2002/summa:ref:refs/heads/release", system: "praxis",
    repositories: ["kemiller2002/summa"], environments: ["ci"], eventTypes: ["observation.detected"] }),
  defineBinding({ subject: "repo:kemiller2002/summa:dokimos", system: "dokimos",
    repositories: ["kemiller2002/summa"], environments: ["ci"], eventTypes: ["observation.detected"] }),
  defineBinding({ subject: "repo:kemiller2002/vitium:ref:refs/heads/main", system: "ci",
    repositories: ["kemiller2002/vitium"], environments: ["ci"], eventTypes: ["observation.detected"] })
];
const claimsFor = (sub, patch = {}) => ({ sub, iat: nowSeconds - 60, exp: nowSeconds + 240, jti: "token-" + sub.length, ...patch });
// The verifier stands in for a real OIDC signature check: a token value maps to verified claims.
const tokens = {
  "praxis-token-0000000000": claimsFor("repo:kemiller2002/summa:ref:refs/heads/main"),
  "praxis-token-1111111111": claimsFor("repo:kemiller2002/summa:ref:refs/heads/main", { jti: "second-token" }),
  "release-token-000000000": claimsFor("repo:kemiller2002/summa:ref:refs/heads/release"),
  "dokimos-token-000000000": claimsFor("repo:kemiller2002/summa:dokimos"),
  "vitiumci-token-00000000": claimsFor("repo:kemiller2002/vitium:ref:refs/heads/main"),
  "expired-token-000000000": claimsFor("repo:kemiller2002/summa:ref:refs/heads/main", { iat: nowSeconds - 900, exp: nowSeconds - 1 }),
  "longlived-token-0000000": claimsFor("repo:kemiller2002/summa:ref:refs/heads/main", { exp: nowSeconds + 86_400 }),
  "unbound-token-000000000": claimsFor("repo:someone/else:ref:refs/heads/main")
};
function memoryStore() {
  const records = new Map();
  return {
    records,
    async putOnce(item) {
      if (records.has(item.pk)) return { created: false, existing: records.get(item.pk) };
      records.set(item.pk, item);
      return { created: true };
    }
  };
}
function fixture(overrides = {}) {
  const store = overrides.store || memoryStore();
  const intake = makeMachineIntake({
    store, bindings,
    verifyWorkloadToken: overrides.verify || (async token => tokens[token] ?? null),
    now: () => now
  });
  return { store, intake, handle: createMachineHttpHandler(intake) };
}
const auth = token => ({ authorization: "Bearer " + token });
const rejects = (promise, code, status) => assert.rejects(promise, error =>
  error instanceof MachineIntakeError && error.code === code && error.status === status);

test("VIT-AC-032: an authenticated failure is stored privately as an untriaged observation with provenance", async () => {
  const { store, intake } = fixture();
  const ack = await intake.submit(envelope(), auth("praxis-token-0000000000"));
  assert.equal(ack.status, "received");
  assert.equal(ack.classification, "untriaged");
  assert.equal(ack.replayed, false);
  const [item] = store.records.values();
  assert.equal(item.kind, "machine-observation");
  assert.equal(item.state, "received");
  assert.equal(item.visibility, "private");
  assert.equal(item.provenance, "application");
  assert.equal(item.principal.subject, "repo:kemiller2002/summa:ref:refs/heads/main");
  assert.equal(item.envelope.source.repository, "kemiller2002/summa");
  assert.equal(item.envelope.evidence[0].sha256, digest);
  assert.ok(!("defectId" in item) && item.state !== "confirmed", "machine events are never auto-promoted");
});

test("spec test 1: identical deliveries give one observation and two acknowledgments", async () => {
  const { store, intake } = fixture();
  const first = await intake.submit(envelope(), auth("praxis-token-0000000000"));
  const second = await intake.submit(envelope(), auth("praxis-token-1111111111"));
  assert.equal(store.records.size, 1);
  assert.deepEqual([first.replayed, second.replayed], [false, true]);
  assert.equal(first.eventId, second.eventId);
  assert.ok(first.acceptedAt);
  assert.equal(first.acceptedAt, second.acceptedAt, "replay reports the original receipt, not a new one");
  assert.equal(first.reference, second.reference);
});

test("spec test 2: same fingerprint on distinct commits/runs keeps two occurrences of one candidate", async () => {
  const { store, intake } = fixture();
  await intake.submit(envelope(), auth("praxis-token-0000000000"));
  await intake.submit(envelope({
    top: { eventId: "1276f8ac-a673-4d62-85a7-5d2292ef0cdd" },
    subject: { commit: commitB, runId: "pipeline-run-124" },
    finding: { observed: "Binding assertion failed at line 57" }
  }), auth("praxis-token-0000000000"));
  const items = [...store.records.values()];
  assert.equal(items.length, 2);
  assert.equal(items[0].fingerprint, items[1].fingerprint);
  const groups = groupOccurrences(items);
  assert.equal(Object.keys(groups).length, 1);
  assert.deepEqual(Object.values(groups)[0].occurrences.map(x => x.commit), [commitA, commitB]);
  // A different check is not silently merged.
  const other = normalizeMachineObservation(envelope({ subject: { checkId: "verify-routes" } }), now);
  assert.notEqual(fingerprint(other), items[0].fingerprint);
  assert.equal(normalizeSignature("Run 123 failed at deadbeefcafe"), normalizeSignature("Run 9 failed at 0123456789ab"));
});

test("failures of one check in two environments of the same run stay two occurrences", () => {
  const stored = (environment, eventId) => {
    const observation = normalizeMachineObservation(envelope({ top: { eventId }, subject: { environment } }), now);
    return { envelope: observation, fingerprint: fingerprint(observation), occurrenceKey: occurrenceKey(observation) };
  };
  const [group, ...others] = Object.values(groupOccurrences([
    stored("staging", "2276f8ac-a673-4d62-85a7-5d2292ef0cdd"), stored("production", "3276f8ac-a673-4d62-85a7-5d2292ef0cdd"),
    // A second delivery from an environment already seen is not a new occurrence.
    stored("production", "4276f8ac-a673-4d62-85a7-5d2292ef0cdd")
  ]));
  assert.equal(others.length, 0, "the environment does not split the candidate");
  assert.equal(group.occurrences.length, 2, "one occurrence per environment");
  assert.deepEqual(group.occurrences.map(x => x.environment), ["staging", "production"]);
  assert.equal(group.deliveries, 3);
});

test("a UUID in the observed text does not split one failure into several candidates", () => {
  const failing = id => normalizeSignature("Request " + id + " failed");
  const expected = failing("1b4e28ba-2fa1-41d2-883f-0016d3cca427");
  assert.equal(failing("6fa459ea-ee8a-4ca4-894e-db77e160355e"), expected);
  assert.equal(failing("6FA459EA-EE8A-4CA4-894E-DB77E160355E"), expected);
  assert.notEqual(normalizeSignature("Order 6fa459ea-ee8a-4ca4-894e-db77e160355e failed"), expected, "the words still tell failures apart");
});

test("replayed eventId with different content or a different workload identity conflicts", async () => {
  const { store, intake } = fixture();
  await intake.submit(envelope(), auth("praxis-token-0000000000"));
  await rejects(intake.submit(envelope({ finding: { summary: "Rewritten history" } }), auth("praxis-token-0000000000")), "event_conflict", 409);
  const original = [...store.records.values()][0];
  assert.equal(original.envelope.finding.summary, "Routing contract failed during regression verification");
  // Another bound producer replaying the same eventId cannot claim authorship.
  await rejects(intake.submit(envelope({ source: { system: "dokimos" } }), auth("dokimos-token-000000000")), "event_conflict", 409);
  await assert.rejects(intake.submit(envelope(), auth("release-token-000000000")), /different workload identity/);
});

test("spec test 3: forged identity, repository scope, expired or long-lived tokens fail safely", async () => {
  const { store, intake } = fixture();
  await rejects(intake.submit(envelope(), {}), "unauthenticated", 401);
  await rejects(intake.submit(envelope(), { authorization: "Basic abc" }), "unauthenticated", 401);
  await rejects(intake.submit(envelope(), auth("unknown-token-000000000")), "unauthenticated", 401);
  await rejects(intake.submit(envelope(), auth("expired-token-000000000")), "unauthenticated", 401);
  await rejects(intake.submit(envelope(), auth("longlived-token-0000000")), "unauthenticated", 401);
  await rejects(intake.submit(envelope(), auth("unbound-token-000000000")), "scope_denied", 403);
  // Claiming another system in the payload is not proof of being that system.
  await rejects(intake.submit(envelope({ source: { system: "tutela" } }), auth("praxis-token-0000000000")), "scope_denied", 403);
  await rejects(intake.submit(envelope({ source: { repository: "kemiller2002/arca" } }), auth("praxis-token-0000000000")), "scope_denied", 403);
  await rejects(intake.submit(envelope({ subject: { environment: "production" } }), auth("praxis-token-0000000000")), "scope_denied", 403);
  await rejects(intake.submit(envelope({ top: { eventType: "verification.passed" }, correlation: { defectId: "VIT-0042", verificationAttemptId: "a-1" } }),
    auth("praxis-token-0000000000")), "scope_denied", 403);
  assert.equal(store.records.size, 0);
});

test("identity verifier outage is distinguishable from bad credentials", async () => {
  const { intake } = fixture({ verify: async () => { throw new Error("jwks timeout"); } });
  await rejects(intake.submit(envelope(), auth("praxis-token-0000000000")), "identity_unavailable", 503);
  const typed = fixture({ verify: async () => { throw new AuthorizationError("unauthenticated", 401, "bad signature"); } });
  await rejects(typed.intake.submit(envelope(), auth("praxis-token-0000000000")), "unauthenticated", 401);
});

test("malformed, unsafe, stale and self-classified envelopes are refused before storage", async () => {
  const { store, intake } = fixture();
  const token = auth("praxis-token-0000000000");
  const cases = [
    [envelope({ top: { extra: true } }), "invalid_observation"],
    [envelope({ top: { schemaVersion: "2.0" } }), "unsupported_version"],
    [envelope({ finding: { classification: "confirmed" } }), "invalid_observation"],
    [envelope({ subject: { commit: "HEAD" } }), "invalid_observation"],
    [envelope({ evidence: [] }), "invalid_observation"],
    [envelope({ evidence: [{ kind: "build-log", uri: "http://example.com/log", sha256: digest }] }), "invalid_observation"],
    [envelope({ evidence: [{ kind: "build-log", uri: "https://user:pw@example.com/log", sha256: digest }] }), "invalid_observation"],
    [envelope({ evidence: [{ kind: "build-log", uri: "https://example.com/log?X-Amz-Signature=abc", sha256: digest }] }), "invalid_observation"],
    [envelope({ evidence: [{ kind: "build-log", uri: "https://example.com/log", sha256: "not-a-digest" }] }), "invalid_observation"],
    [envelope({ finding: { observed: "token ghp_abcdefghijklmnopqrstuvwxyz0123" } }), "invalid_observation"],
    [envelope({ finding: { observed: "bad\u0007bell" } }), "invalid_observation"],
    [envelope({ top: { eventType: "verification.failed" } }), "invalid_observation"],
    [envelope({ observedAt: "2026-09-01T00:00:00Z" }), "stale_observation"],
    [envelope({ observedAt: "2026-10-08T13:00:00Z" }), "invalid_observation"]
  ];
  for (const [body, code] of cases) {
    await assert.rejects(intake.submit(body, token), error => error.code === code, JSON.stringify(body).slice(0, 120));
  }
  assert.equal(store.records.size, 0);
});

test("security findings are routed as restricted, never as ordinary private or public records", async () => {
  const { store, intake } = fixture();
  await intake.submit(envelope({ finding: { category: "security-finding" } }), auth("praxis-token-0000000000"));
  assert.equal([...store.records.values()][0].visibility, "restricted-security");
});

test("spec test 8: Vitium's own CI cannot create a reporting feedback loop", async () => {
  const { store, intake } = fixture();
  const own = envelope({ source: { system: "ci", repository: "kemiller2002/vitium" }, subject: { workItemId: null } });
  assert.equal((await intake.submit(own, auth("vitiumci-token-00000000"))).status, "received");
  // Vitium posts an issue update carrying its causation marker; the CI adapter reacts to it.
  const echo = envelope({ top: { eventId: "2276f8ac-a673-4d62-85a7-5d2292ef0cdd" },
    source: { system: "ci", repository: "kemiller2002/vitium" }, correlation: { causationEventId: "vitium:issue-update-17" } });
  const suppressed = await intake.submit(echo, auth("vitiumci-token-00000000"));
  assert.equal(suppressed.status, "suppressed");
  assert.equal((await intake.submit(own, auth("vitiumci-token-00000000"))).replayed, true);
  assert.equal(store.records.size, 1);
});

test("storage failures never acknowledge receipt", async () => {
  const broken = fixture({ store: { async putOnce() { throw new Error("throttled"); } } });
  await rejects(broken.intake.submit(envelope(), auth("praxis-token-0000000000")), "storage_unavailable", 503);
  const lying = fixture({ store: { async putOnce() { return {}; } } });
  await rejects(lying.intake.submit(envelope(), auth("praxis-token-0000000000")), "storage_unavailable", 503);
});

const request = (body, overrides = {}) => ({
  rawPath: "/api/v1/observations", requestContext: { http: { method: "POST" }, requestId: "req-1" },
  headers: { "content-type": "application/json", authorization: "Bearer praxis-token-0000000000" },
  body: JSON.stringify(body), ...overrides
});

test("machine HTTP boundary is separate from the public Turnstile route and refuses browsers", async () => {
  const { handle } = fixture();
  const created = await handle(request(envelope()));
  assert.equal(created.statusCode, 201);
  assert.equal(created.headers["access-control-allow-origin"], undefined);
  assert.equal((await handle(request(envelope()))).statusCode, 200);
  const browser = await handle(request(envelope(), { headers: { origin: "https://vitium.echelonfoundry.com", "content-type": "application/json", authorization: "Bearer praxis-token-0000000000" } }));
  assert.equal(browser.statusCode, 403);
  assert.equal((await handle(request(envelope(), { rawPath: "/api/v1/reports" }))).statusCode, 404);
  assert.equal((await handle(request(envelope(), { headers: { "content-type": "text/plain", authorization: "Bearer praxis-token-0000000000" } }))).statusCode, 415);
  assert.equal((await handle(request(envelope(), { body: "x".repeat(40_000) }))).statusCode, 413);
  assert.equal((await handle(request(envelope(), { body: "{" }))).statusCode, 400);
  const anonymous = await handle(request(envelope(), { headers: { "content-type": "application/json" } }));
  assert.equal(anonymous.statusCode, 401);
  assert.ok(!anonymous.body.includes("Routing contract"), "errors do not echo observation content");
});

test("the .NET wire format (+00:00 offsets, 7 fractional digits) is accepted and stored in UTC", async () => {
  const { store, intake } = fixture();
  await intake.submit(envelope({ observedAt: "2026-10-08T11:59:00.1234567+00:00" }), auth("praxis-token-0000000000"));
  assert.equal([...store.records.values()][0].envelope.observedAt, "2026-10-08T11:59:00.123Z");
  const shifted = normalizeMachineObservation(envelope({ observedAt: "2026-10-08T07:59:00-04:00" }), now);
  assert.equal(shifted.observedAt, "2026-10-08T11:59:00.000Z");
  assert.throws(() => normalizeMachineObservation(envelope({ observedAt: "2026-10-08T11:59:00" }), now), /observedAt/);
});

test("receipts match the F# Receipt contract and are stable across replays", async () => {
  const { intake } = fixture();
  const ack = await intake.submit(envelope(), auth("praxis-token-0000000000"));
  assert.equal(ack.reference, "VIT-M0276F8ACA6734D6285A75D2292EF0CDD");
  assert.deepEqual([ack.schemaVersion, ack.status, ack.acceptedAt, ack.replayed], ["1.0", "received", now, false]);
  const echo = await intake.submit(envelope({ top: { eventId: "3276f8ac-a673-4d62-85a7-5d2292ef0cdd" }, correlation: { causationEventId: "vitium:x" } }), auth("praxis-token-0000000000"));
  assert.ok(echo.reference.startsWith("VIT-M") && echo.status === "suppressed");
});

test("an Idempotency-Key that disagrees with the eventId is refused, and a matching one is accepted", async () => {
  const { store, intake } = fixture();
  await rejects(intake.submit(envelope(), { ...auth("praxis-token-0000000000"), idempotencyKey: "1276f8ac-a673-4d62-85a7-5d2292ef0cdd" }), "idempotency_mismatch", 400);
  assert.equal(store.records.size, 0);
  const ack = await intake.submit(envelope(), { ...auth("praxis-token-0000000000"), idempotencyKey: "0276F8AC-A673-4D62-85A7-5D2292EF0CDD" });
  assert.equal(ack.status, "received");
});

const verificationResult = (patch = {}) => ({
  schemaVersion: "1.0", eventId: "e9d2d556-41ec-4cc4-bd0a-d03a5b0db188", defectId: "VIT-1234", attemptId: "fix-2",
  candidateRevision: commitA, workItemId: "WI-0042", expectedDefectRevision: 3, outcome: "failed",
  source: { system: "praxis", repository: "kemiller2002/summa", installationId: "praxis-ci-1", version: "3.7.2" },
  evidence: [{ kind: "test-result", uri: "https://github.com/kemiller2002/summa/actions/runs/9", sha256: digest }],
  observedAt: "2026-10-08T11:59:00+00:00", ...patch
});

test("verification results are stored as evidence under the binding's verification scope", async () => {
  const { store, intake, handle } = fixture();
  const ack = await intake.submitVerificationResult(verificationResult(), auth("praxis-token-0000000000"));
  assert.equal(ack.status, "received");
  const [item] = store.records.values();
  assert.equal(item.kind, "machine-verification-result");
  assert.equal(item.envelope.eventType, "verification.failed");
  assert.deepEqual([item.envelope.correlation.defectId, item.envelope.correlation.verificationAttemptId, item.envelope.subject.commit], ["VIT-1234", "fix-2", commitA]);
  assert.equal(item.state, "received", "a verification result never changes defect state by itself");
  // The praxis binding does not list verification.passed, so a pass is out of scope.
  await rejects(intake.submitVerificationResult(verificationResult({ eventId: "f9d2d556-41ec-4cc4-bd0a-d03a5b0db188", outcome: "passed" }), auth("praxis-token-0000000000")), "scope_denied", 403);
  // A forged outcome is a contract violation (400), not merely an out-of-scope event type.
  await rejects(intake.submitVerificationResult(verificationResult({ eventId: "c9d2d556-41ec-4cc4-bd0a-d03a5b0db188", outcome: "resolved" }), auth("praxis-token-0000000000")), "invalid_observation", 400);
  for (const patch of [{ outcome: "resolved" }, { expectedDefectRevision: -1 }, { expectedDefectRevision: "3" }, { candidateRevision: "sha-2" },
    { defectId: "" }, { extra: 1 }, { evidence: [] }, { schemaVersion: "2.0" }]) {
    await assert.rejects(intake.submitVerificationResult(verificationResult({ eventId: "a9d2d556-41ec-4cc4-bd0a-d03a5b0db188", ...patch }), auth("praxis-token-0000000000")),
      MachineIntakeError, JSON.stringify(patch));
  }
  const routed = await handle(request(verificationResult({ eventId: "b9d2d556-41ec-4cc4-bd0a-d03a5b0db188" }), { rawPath: "/api/v1/verification-results" }));
  assert.equal(routed.statusCode, 201);
  // The same eventId cannot be reused across the two routes.
  const crossRoute = await handle(request(envelope({ top: { eventId: "b9d2d556-41ec-4cc4-bd0a-d03a5b0db188" } })));
  assert.equal(crossRoute.statusCode, 409);
});

test("a report the server stored but could not confirm is requeued without a second record", async () => {
  const { store, intake } = fixture();
  const submit = raw => intake.submit(raw, auth("praxis-token-0000000000"));
  const lost = async raw => { await submit(raw); throw new Error("connection reset"); };
  const outbox = await drain(enqueue(createOutbox({ maxAttempts: 1 }), envelope(), now), lost, now);
  assert.deepEqual([outbox.deadLetters.length, store.records.size], [1, 1]);
  const requeued = requeue(outbox, envelope().eventId, { actor: "operator-1", reason: "network repaired" }, now);
  const receipts = [];
  const done = await drain(requeued, async raw => { receipts.push(await submit(raw)); return { status: 200 }; }, now);
  assert.deepEqual([done.delivered.length, done.deadLetters.length, store.records.size], [1, 0, 1]);
  assert.deepEqual(receipts.map(ack => ack.replayed), [true]);
});

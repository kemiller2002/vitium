import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The real operator CLI runs in a temporary copy, next to a stand-in for the AWS packages.
// The stand-in follows the DynamoDB paging rule: a page that reaches Limit returns the last key it read.
const fakeDynamo = `
import { readFileSync } from "node:fs";
export class QueryCommand { constructor(input) { this.input = input; } }
export class GetItemCommand {}
export class UpdateItemCommand {}
export class DynamoDBClient {
  async send({ input }) {
    const sort = row => row.reviewQueueSk.S + row.pk.S;
    const waiting = JSON.parse(readFileSync(process.env.FAKE_TABLE, "utf8"))
      .filter(row => row.reviewQueuePk.S === input.ExpressionAttributeValues[":queue"].S)
      .sort((a, b) => sort(a) < sort(b) ? -1 : 1);
    const from = input.ExclusiveStartKey ? waiting.filter(row => sort(row) > sort(input.ExclusiveStartKey)) : waiting;
    const Items = from.slice(0, input.Limit);
    return { Items, ...(Items.length === input.Limit ? { LastEvaluatedKey: Items.at(-1) } : {}) };
  }
}`;
const fakeSts = `
export class GetCallerIdentityCommand {}
export class STSClient { async send() { return { Arn: "arn:aws:iam::000000000000:user/synthetic" }; } }`;
const key = n => "REQUEST#" + String(n).padStart(64, "0");
const row = n => ({ pk: { S: key(n) }, reviewQueuePk: { S: "QUEUE#pending" }, reviewQueueSk: { S: String(n).padStart(4, "0") + "#VIT-TEST" + n } });

const withQueue = (count, use) => {
  const work = mkdtempSync(join(tmpdir(), "vitium-triage-cli-"));
  try {
    cpSync(fileURLToPath(new URL("../service", import.meta.url)), join(work, "service"), { recursive: true });
    Object.entries({ "client-dynamodb": fakeDynamo, "client-sts": fakeSts }).forEach(([name, source]) => {
      const folder = join(work, "node_modules", "@aws-sdk", name);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "@aws-sdk/" + name, type: "module", exports: "./index.mjs" }));
      writeFileSync(join(folder, "index.mjs"), source);
    });
    const table = join(work, "table.json");
    writeFileSync(table, JSON.stringify(Array.from({ length: count }, (_, i) => row(i + 1))));
    return use((...args) => {
      const run = spawnSync(process.execPath, [join(work, "service", "triage-cli.mjs"), "queue", ...args],
        { encoding: "utf8", env: { ...process.env, REPORTS_TABLE_NAME: "synthetic", FAKE_TABLE: table } });
      return { status: run.status, stderr: run.stderr, page: run.status === 0 ? JSON.parse(run.stdout) : null };
    });
  } finally { rmSync(work, { recursive: true, force: true }); }
};
const token = value => Buffer.from(JSON.stringify(value)).toString("base64url");

test("operators can page through every open report, not only the 50 oldest", () => withQueue(101, queue => {
  const first = queue().page;
  assert.deepEqual(first.pendingKeys, Array.from({ length: 50 }, (_, i) => key(i + 1)));
  assert.equal(first.partialPage, true);
  const second = queue("--after=" + first.nextPage).page;
  assert.deepEqual(second.pendingKeys, Array.from({ length: 50 }, (_, i) => key(i + 51)));
  const third = queue("--after=" + second.nextPage).page;
  assert.deepEqual(third, { pendingKeys: [key(101)], partialPage: false, nextPage: null });
}));

test("a page token that this queue could not have issued is refused, not treated as the first page", () => withQueue(1, queue => {
  const sk = "0001#VIT-TEST1";
  ["", "not-a-token", token(null), token({ pk: key(1) }), token({ pk: "MOBS#1", sk }), token({ pk: key(1), sk: 1 })].forEach(value => {
    const refused = queue("--after=" + value);
    assert.equal(refused.status, 2, value);
    assert.match(refused.stderr, /page token/);
  });
}));

test("an option without = is refused instead of ignored", () => withQueue(1, queue => {
  const run = queue("--after", "anything");
  assert.equal(run.status, 2);
  assert.match(run.stderr, /^Usage:/);
}));

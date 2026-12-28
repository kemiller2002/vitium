import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const projects = ["src/Vitium.Contracts/Vitium.Contracts.fsproj", "src/Vitium.Client/Vitium.Client.fsproj"];
const workflow = read(".github/workflows/nuget-publish.yml");

test("both packages carry the licence as a file, which nuget.org accepts for this licence", () => {
  projects.forEach(path => {
    const project = read(path);
    // nuget.org accepts a licence expression only for OSI- or FSF-approved licences.
    assert.doesNotMatch(project, /<PackageLicenseExpression>/, path);
    assert.match(project, /<PackageLicenseFile>LICENSE<\/PackageLicenseFile>/, path);
    ["LICENSE", "NOTICE"].forEach(file =>
      assert.ok(project.includes(`<None Include="../../${file}" Pack="true" PackagePath="/" />`), path + " packs " + file));
  });
});

// The last step of the workflow is its publish step; the script is run as written.
const publishScript = workflow.slice(workflow.indexOf("- name: Publish Contracts first")).split("run: |\n")[1]
  .split("\n").map(line => line.replace(/^ {10}/, "")).join("\n");
// Stand-in for `dotnet nuget push` against a feed that already holds some packages: a repeated upload is a 409,
// which fails the command unless --skip-duplicate is given. FAIL_ONCE names an upload that is refused the first time.
const fakeDotnet = `#!/usr/bin/env bash
file="$(basename "$3")"
if [ -e "$FEED/$file" ]; then
  [[ " $* " == *" --skip-duplicate "* ]] && exit 0
  echo "409 (Conflict)" >&2; exit 1
fi
if [[ "$file" == "$FAIL_ONCE"* && ! -e "$FEED/../failed" ]]; then touch "$FEED/../failed"; echo "503" >&2; exit 1; fi
touch "$FEED/$file"
`;

test("a release that failed after its first upload completes when the workflow is run again", () => {
  const work = mkdtempSync(join(tmpdir(), "vitium-release-"));
  try {
    const [bin, feed] = ["bin", "feed"].map(name => join(work, name));
    [bin, feed].forEach(folder => mkdirSync(folder));
    writeFileSync(join(bin, "dotnet"), fakeDotnet);
    chmodSync(join(bin, "dotnet"), 0o755);
    const publish = () => spawnSync("bash", ["-c", publishScript], { cwd: work, encoding: "utf8", env: {
      ...process.env, PATH: bin + ":" + process.env.PATH, FEED: feed, FAIL_ONCE: "EchelonFoundry.Vitium.Client",
      GITHUB_REF_NAME: "vitium-nuget-v0.1.0-preview.1", NUGET_API_KEY: "synthetic" } });
    assert.notEqual(publish().status, 0, "a refused upload still fails the run");
    assert.deepEqual(readdirSync(feed), ["EchelonFoundry.Vitium.Contracts.0.1.0-preview.1.nupkg"]);
    const rerun = publish();
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.deepEqual(readdirSync(feed).sort(), ["Client", "Contracts"].map(name => `EchelonFoundry.Vitium.${name}.0.1.0-preview.1.nupkg`));
  } finally { rmSync(work, { recursive: true, force: true }); }
});

test("only a release tag can publish, because a rerun does not compare contents with the published version", () => {
  assert.match(workflow, /if: .*github\.ref_type == 'tag' && startsWith\(github\.ref_name, 'vitium-nuget-v'\)/);
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { getBridgeToken } from "../src/settings.mjs";

async function withSettings(run) {
  const directory = await mkdtemp(resolve(tmpdir(), "installer-settings-"));
  try { await run(resolve(directory, "settings.json"), directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test("first launches share one private token, persist it, and isolate installations", async () => {
  await withSettings(async (file, directory) => {
    const tokens = await Promise.all([getBridgeToken(file), getBridgeToken(file)]);
    assert.match(tokens[0], /^[a-f0-9]{64}$/);
    assert.equal(tokens[0], tokens[1]);
    assert.equal(await getBridgeToken(file), tokens[0]);
    assert.equal(JSON.parse(await readFile(file, "utf8")).bridgeToken, tokens[0]);
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(directory), ["settings.json"]);
    await withSettings(async other => assert.notEqual(await getBridgeToken(other), tokens[0]));
  });
});

test("invalid settings fail instead of silently changing the paired token", async () => {
  await withSettings(async file => {
    await writeFile(file, JSON.stringify({ bridgeToken: "invalid" }));
    await assert.rejects(getBridgeToken(file), /Invalid installer bridge token/);
    await writeFile(file, "{");
    await assert.rejects(getBridgeToken(file), SyntaxError);
  });
});

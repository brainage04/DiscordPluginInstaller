import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { BRIDGE_NAME, BRIDGE_VERSION, prepareBridgeRepository } from "../src/bridge.mjs";
import { createPluginServer, requireManagerBridge } from "../src/revenge.mjs";

const token = "c".repeat(64);

async function withBridgeServer(run) {
  const root = await mkdtemp(resolve(tmpdir(), "bridge-pairing-"));
  let server;
  try {
    await prepareBridgeRepository(root, token);
    server = await createPluginServer([{ name: BRIDGE_NAME }], new Map([[BRIDGE_NAME, root]]), {
      bind: "127.0.0.1", port: 0, bridgeToken: token
    });
    await run(server);
  } finally {
    if (server) await new Promise(resolve => server.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

test("public bridge paths cannot disclose the installer credential", async () => {
  await withBridgeServer(async server => {
    const source = server.urls.get(BRIDGE_NAME);
    const origin = new URL(source).origin;
    for (const filename of ["index.js", "manifest.json"]) {
      assert.equal((await fetch(`${origin}/${BRIDGE_NAME}/${filename}`)).status, 404);
      assert.equal((await fetch(`${origin}/${BRIDGE_NAME}/wrong-capability/${filename}`)).status, 404);
    }
    const response = await fetch(`${source}index.js`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), new RegExp(token));
    assert.equal((await (await fetch(`${source}manifest.json`)).json()).name, BRIDGE_NAME);
    assert.equal(source.includes(token), false);
  });
});

for (const priorState of ["missing", "published-token bridge"]) {
  test(`pairing a ${priorState} keeps the download available and retries with the private token`, async () => {
    await withBridgeServer(async server => {
      let paired = false;
      const links = [];
      const controller = { async openUrl(link) { links.push(new URL(link)); } };
      const transport = {
        ...server,
        waitForBridgeResult() {
          return paired
            ? Promise.resolve({ ok: true, bridgeVersion: BRIDGE_VERSION })
            : Promise.reject(new Error(`${priorState} did not respond`));
        }
      };
      await requireManagerBridge(controller, transport, server.urls.get(BRIDGE_NAME), token, async source => {
        assert.equal((await fetch(`${source}index.js`)).status, 200);
        assert.equal(links.length, 1);
        paired = true;
      });
      assert.equal(links.length, 2);
      for (const link of links) assert.equal(link.searchParams.get("token"), token);
      assert.equal((await fetch(`${server.urls.get(BRIDGE_NAME)}index.js`)).status, 200);
    });
  });
}

test("cancelling pairing propagates cancellation without retrying", async () => {
  const links = [];
  await assert.rejects(requireManagerBridge(
    { async openUrl(link) { links.push(link); } },
    { waitForBridgeResult() { return Promise.reject(new Error("No bridge")); }, callbackUrl() { return "https://callback.example/"; } },
    "https://plugins.example/private-bridge/", token,
    async () => { throw new Error("Pairing cancelled"); }
  ), /Pairing cancelled/);
  assert.equal(links.length, 1);
});

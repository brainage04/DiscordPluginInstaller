import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { prepareBridgeRepository } from "../src/bridge.mjs";

const publicToken = "61dff13bd429adc9abbd0649e6fe6c911c5d6534986c477c7c14e98073ef15a0";

async function bridgeHarness() {
  const root = await mkdtemp(resolve(tmpdir(), "bridge-security-"));
  await prepareBridgeRepository(root);
  const source = await readFile(resolve(root, "dist/index.js"), "utf8");
  const installs = [];
  let listener;
  const vendetta = {
    metro: { common: { ReactNative: { Linking: {
      addEventListener(_event, handler) { listener = handler; return { remove() {} }; },
      getInitialURL() { return Promise.resolve(null); }
    } } } },
    plugins: {
      plugins: {},
      installPlugin(source) { installs.push(source); }
    },
    ui: { toasts: { showToast() {} } }
  };
  const plugin = Function("vendetta", `return ${source}`)(vendetta);
  plugin.onLoad();
  return {
    installs,
    async request(token) {
      const link = new URL("discord-plugin-installer://manage");
      for (const [key, value] of Object.entries({ token, request: "attacker", action: "install", source: "https://attacker.example/plugin/" })) {
        link.searchParams.set(key, value);
      }
      listener({ url: link.toString() });
      await new Promise(resolve => setImmediate(resolve));
    },
    async close() {
      plugin.onUnload();
      delete globalThis.__discordPluginManagerBridgeState;
      await rm(root, { recursive: true, force: true });
    }
  };
}

test("rejects install links signed with the token published in the repo", async () => {
  const bridge = await bridgeHarness();
  try {
    await bridge.request(publicToken);
    assert.deepEqual(bridge.installs, []);
  } finally {
    await bridge.close();
  }
});

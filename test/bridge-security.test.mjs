import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { prepareBridgeRepository } from "../src/bridge.mjs";

const publicToken = "61dff13bd429adc9abbd0649e6fe6c911c5d6534986c477c7c14e98073ef15a0";
const installToken = "b".repeat(64);

async function bridgeHarness() {
  const root = await mkdtemp(resolve(tmpdir(), "bridge-security-"));
  await prepareBridgeRepository(root, installToken);
  const source = await readFile(resolve(root, "dist/index.js"), "utf8");
  const installs = [];
  const confirmations = [];
  const removals = [];
  const oldSource = "https://plugins.example/former/";
  const installed = { [oldSource]: { enabled: true, manifest: { name: "Former" } } };
  let listener;
  const vendetta = {
    metro: { common: { ReactNative: {
      Alert: { alert(title, message, buttons, options) { confirmations.push({ title, message, buttons, options }); } },
      Linking: {
        addEventListener(_event, handler) { listener = handler; return { remove() {} }; },
        getInitialURL() { return Promise.resolve(null); }
      }
    } } },
    plugins: {
      plugins: installed,
      installPlugin(source) { installs.push(source); },
      removePlugin(source) { removals.push(source); delete installed[source]; }
    },
    ui: { toasts: { showToast() {} } }
  };
  const plugin = Function("vendetta", `return ${source}`)(vendetta);
  plugin.onLoad();
  return {
    installs,
    confirmations,
    removals,
    installed,
    oldSource,
    async request(token, action = "install", formerNames = ["Former"]) {
      const link = new URL("discord-plugin-installer://manage");
      for (const [key, value] of Object.entries({
        token, request: "attacker", action, source: "https://attacker.example/plugin/",
        formerNames: JSON.stringify(formerNames)
      })) {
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

for (const action of ["install", "reinstall"]) {
  test(`${action} waits for an explicit confirm tap`, async () => {
    const bridge = await bridgeHarness();
    try {
      await bridge.request(installToken, action);
      assert.deepEqual(bridge.installs, []);
      assert.deepEqual(bridge.removals, []);
      assert.equal(bridge.installed[bridge.oldSource].enabled, true);
      assert.equal(bridge.confirmations.length, 1);
      assert.match(bridge.confirmations[0].message, /https:\/\/attacker.example\/plugin\//);
      bridge.confirmations[0].buttons[1].onPress();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(bridge.installs, ["https://attacker.example/plugin/"]);
      assert.deepEqual(bridge.removals, [bridge.oldSource]);
      assert.equal(bridge.installed[bridge.oldSource], undefined);
    } finally {
      await bridge.close();
    }
  });

  for (const cancel of ["button", "dismiss"]) {
    test(`${action} does not install after ${cancel}`, async () => {
      const bridge = await bridgeHarness();
      try {
        await bridge.request(installToken, action);
        const confirmation = bridge.confirmations[0];
        if (cancel === "button") confirmation.buttons[0].onPress();
        else confirmation.options.onDismiss();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(bridge.installs, []);
        assert.deepEqual(bridge.removals, []);
        assert.equal(bridge.installed[bridge.oldSource].enabled, true);
      } finally {
        await bridge.close();
      }
    });
  }
}

test("malformed former-name cleanup cannot mutate installed plugins", async () => {
  for (const formerNames of ["Former", [null]]) {
    const bridge = await bridgeHarness();
    try {
      await bridge.request(installToken, "install", formerNames);
      assert.deepEqual(bridge.installs, []);
      assert.deepEqual(bridge.removals, []);
      assert.deepEqual(bridge.confirmations, []);
      assert.equal(bridge.installed[bridge.oldSource].enabled, true);
    } finally {
      await bridge.close();
    }
  }
});

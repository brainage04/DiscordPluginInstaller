import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

import { prepareRepositories } from "../src/repositories.mjs";

const plugin = { name: "Alpha", repository: "https://example.com/Alpha.git" };

async function withLocalRepository(run) {
  const root = await mkdtemp(resolve(tmpdir(), "installer-repositories-"));
  const local = resolve(root, "local");
  await mkdir(local, { recursive: true });
  await writeFile(resolve(local, "index.ts"), "export default {};");
  try {
    await run(root, local);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("resolves a local repository override regardless of name casing", async () => {
  await withLocalRepository(async (root, local) => {
    const prepared = await prepareRepositories([plugin], {
      cacheDirectory: resolve(root, "cache"),
      overrides: new Map([["alpha", local]])
    });
    assert.equal(prepared.get("Alpha"), local);
  });
});

test("rejects an empty override path instead of cloning the catalog repository", async () => {
  await withLocalRepository(async root => {
    await assert.rejects(
      prepareRepositories([plugin], {
        cacheDirectory: resolve(root, "cache"),
        overrides: new Map([["Alpha", ""]])
      }),
      /Alpha has an empty path/
    );
  });
});

test("rejects a local repository override that names no selected plugin", async () => {
  await withLocalRepository(async (root, local) => {
    await assert.rejects(
      prepareRepositories([plugin], {
        cacheDirectory: resolve(root, "cache"),
        overrides: new Map([["Typo", local]])
      }),
      /unselected plugin: Typo/
    );
  });
});

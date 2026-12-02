import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = new RegExp(`^[a-f0-9]{${TOKEN_BYTES * 2}}$`);

export async function getBridgeToken(settingsFile = resolve(
  process.env.XDG_CONFIG_HOME || resolve(homedir(), ".config"),
  "discord-plugin-installer", "settings.json"
)) {
  try {
    const settings = JSON.parse(await readFile(settingsFile, "utf8"));
    if (!TOKEN_PATTERN.test(settings.bridgeToken)) throw new Error("Invalid installer bridge token in settings");
    return settings.bridgeToken;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  await mkdir(dirname(settingsFile), { recursive: true, mode: 0o700 });
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const temporary = `${settingsFile}.${token}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ bridgeToken: token })}\n`, { flag: "wx", mode: 0o600 });
    try {
      await link(temporary, settingsFile);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  } finally {
    await unlink(temporary);
  }
  return getBridgeToken(settingsFile);
}

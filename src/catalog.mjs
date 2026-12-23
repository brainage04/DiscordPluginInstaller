import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function loadCatalog(path = resolve(ROOT, "catalog.json")) {
  const catalog = JSON.parse(await readFile(path, "utf8"));
  if (catalog.version !== 1 || !Array.isArray(catalog.plugins)) {
    throw new Error(`Unsupported plugin catalog: ${path}`);
  }

  const names = new Set();
  const directories = new Set();
  for (const plugin of catalog.plugins) {
    if (!isPathSegment(plugin.name)
      || !isRepositoryUrl(plugin.repository)
      || !isPathSegment(plugin.directory)
      || !Array.isArray(plugin.platforms)
      || plugin.platforms.some(platform => typeof platform !== "string")) {
      throw new Error(`Invalid plugin catalog entry: ${JSON.stringify(plugin)}`);
    }
    plugin.renamedFrom ??= [];
    if (!Array.isArray(plugin.renamedFrom)
      || plugin.renamedFrom.some(former => !former?.name || !isPathSegment(former.directory))) {
      throw new Error(`Invalid renamedFrom in catalog entry: ${plugin.name}`);
    }
    for (const directory of pluginDirectories(plugin)) {
      if (directories.has(directory)) throw new Error(`Duplicate plugin directory: ${directory}`);
      directories.add(directory);
    }
    if (plugin.revengeSource !== undefined && !isPublishedSource(plugin.revengeSource)) {
      throw new Error(`Invalid revengeSource in catalog entry: ${plugin.name} (must be an https URL ending in /)`);
    }
    for (const name of knownNames(plugin)) {
      const key = name.toLowerCase();
      if (names.has(key)) throw new Error(`Duplicate plugin name: ${name}`);
      names.add(key);
    }
  }

  return catalog.plugins;
}

function isPathSegment(value) {
  return typeof value === "string"
    && value.length > 0
    && value !== "."
    && value !== ".."
    && !value.includes("/")
    && !value.includes("\\")
    && !value.includes("\0");
}

function isRepositoryUrl(value) {
  // new URL() repairs "https:/host", which Git would read as an SSH address.
  if (typeof value !== "string" || !value.startsWith("https://")) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && Boolean(url.hostname)
      && !url.username
      && !url.password
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}

function isPublishedSource(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname.endsWith("/") && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export function knownNames(plugin) {
  return [plugin.name, ...(plugin.renamedFrom ?? []).map(former => former.name)];
}

export function partitionRevengeSources(plugins, overrides = new Map()) {
  const overridden = new Set([...overrides.keys()].map(name => name.toLowerCase()));
  const published = new Map();
  const local = [];
  for (const plugin of plugins) {
    if (plugin.revengeSource && !overridden.has(plugin.name.toLowerCase())) published.set(plugin.name, plugin.revengeSource);
    else local.push(plugin);
  }
  return { published, local };
}

export function pluginDirectories(plugin) {
  return [plugin.directory, ...(plugin.renamedFrom ?? []).map(former => former.directory)];
}

export function selectPlugins(catalog, platform, requested = []) {
  const available = catalog.filter(plugin => plugin.platforms.includes(platform));
  const selected = [];
  const add = plugin => {
    if (!selected.includes(plugin)) selected.push(plugin);
  };
  const magic = name => name.toLowerCase();

  if (requested.some(name => magic(name) === "all")) {
    available.forEach(add);
  } else if (requested.length === 0 || requested.some(name => magic(name) === "default")) {
    available.filter(plugin => plugin.default).forEach(add);
  }

  for (const name of requested) {
    if (magic(name) === "all" || magic(name) === "default") continue;
    const plugin = available.find(candidate =>
      knownNames(candidate).some(known => known.toLowerCase() === name.toLowerCase())
    );
    if (!plugin) throw new Error(`Unknown ${platform} plugin: ${name}`);
    add(plugin);
  }
  return selected;
}

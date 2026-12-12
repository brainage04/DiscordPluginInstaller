import { assert, choice, expect, host, test, type Choice } from '@anomaly/tear/mbt';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  BRIDGE_HOST,
  BRIDGE_NAME,
  BRIDGE_SCHEME,
  BRIDGE_VERSION,
  prepareBridgeRepository,
} from '../src/bridge.mjs';
import { buildVencordPlugins, configureVencordPlugins } from '../src/vencord.mjs';
import { getBridgeToken } from '../src/settings.mjs';

const TEST_TOKEN = 'a'.repeat(64);
const MANAGER_URL = 'https://plugins.example/Manager/';
const ALPHA_LEGACY_URL = 'https://plugins.example/Alpha-legacy/';
const ALPHA_V1_URL = 'https://plugins.example/Alpha-v1/';
const ALPHA_V2_URL = 'https://plugins.example/Alpha-v2/';
const BETA_URL = 'https://plugins.example/Beta/';
const HTTP_URL = 'http://insecure.example/Bad/';

const MANIFESTS: Record<string, { name: string }> = {
  [MANAGER_URL]: { name: BRIDGE_NAME },
  [ALPHA_LEGACY_URL]: { name: 'AlphaOld' },
  [ALPHA_V1_URL]: { name: 'Alpha' },
  [ALPHA_V2_URL]: { name: 'Alpha' },
  [BETA_URL]: { name: 'Beta' },
};

type BridgeAction =
  | { op: 'install'; name: string; source: string; formerNames: string[]; confirm: boolean }
  | { op: 'reinstall'; name: string; source: string; formerNames: string[]; confirm: boolean }
  | { op: 'uninstall'; name: string; source: string }
  | { op: 'setEnabled'; name: string; source: string; enabled: boolean }
  | { op: 'status' }
  | { op: 'replayLast' }
  | { op: 'badToken' }
  | { op: 'lifecycle'; kind: 'reload' | 'unload' };

interface BridgeReport {
  requestId: string;
  ok: boolean;
  action: string;
  error?: string;
  bridgeVersion?: number;
  plugins?: Array<{ id: string; name: string; enabled: boolean }>;
  installed?: boolean;
  restartRequired?: boolean;
  removed?: string[];
  uninstalled?: string[];
}

interface PluginSummary {
  id: string;
  name: string;
  enabled: boolean;
}

interface BridgeSnapshot {
  managerPresent: boolean;
  activeListeners: number;
  loaded: boolean;
  installedSummary: PluginSummary[];
  expectedSummary: PluginSummary[];
  duplicateNames: string[];
  lastReport: BridgeReport | null;
  lastAction: BridgeAction | null;
  opCountDelta: number;
  reportCountDelta: number;
  expectedOk: boolean | null;
  expectedRestartRequired: boolean;
}

function summarize(map: Map<string, { name: string; enabled: boolean }>): PluginSummary[] {
  return [...map.entries()]
    .map(([id, entry]) => ({ id, name: entry.name, enabled: entry.enabled }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

class BridgeVmHost {
  root = '';
  source = '';
  readonly plant: boolean;
  readonly installed: Record<string, { enabled: boolean; manifest: { name: string } }> = {};
  readonly expected = new Map<string, { name: string; enabled: boolean }>();
  readonly reports = new Map<string, BridgeReport>();
  readonly listeners = new Set<(event: { url: string }) => void>();
  plugin: { onLoad(): void; onUnload(): void } | null = null;
  loaded = false;
  confirmNext = true;
  seq = 0;
  opCount = 0;
  reportCount = 0;
  lastUrl: string | null = null;
  lastReport: BridgeReport | null = null;
  lastAction: BridgeAction | null = null;
  lastOpDelta = 0;
  lastReportDelta = 0;
  expectedOk: boolean | null = null;
  expectedRestartRequired = false;
  originalFetch = globalThis.fetch;

  constructor(plant: boolean) {
    this.plant = plant;
  }

  async init(): Promise<void> {
    this.root = await mkdtemp(resolve(tmpdir(), 'dpi-tear-bridge-'));
    await prepareBridgeRepository(this.root, TEST_TOKEN);
    this.source = await readFile(resolve(this.root, 'dist', 'index.js'), 'utf8');
    delete (globalThis as Record<string, unknown>).__discordPluginManagerBridgeState;

    this.installed[MANAGER_URL] = { enabled: true, manifest: MANIFESTS[MANAGER_URL]! };
    this.installed[ALPHA_LEGACY_URL] = { enabled: true, manifest: MANIFESTS[ALPHA_LEGACY_URL]! };
    this.expected.set(MANAGER_URL, { name: BRIDGE_NAME, enabled: true });
    this.expected.set(ALPHA_LEGACY_URL, { name: 'AlphaOld', enabled: true });

    globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
      this.reportCount += 1;
      if (options?.body && typeof options.body === 'string') {
        const rep = JSON.parse(options.body) as BridgeReport;
        this.reports.set(rep.requestId, rep);
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const self = this;
    const vendetta = {
      metro: {
        common: {
          ReactNative: {
            Alert: {
              alert(_title: string, _msg: string, buttons: Array<{ onPress: () => void }>) {
                const idx = self.confirmNext ? 1 : 0;
                buttons[idx]!.onPress();
              },
            },
            Linking: {
              addEventListener(_event: string, listener: (event: { url: string }) => void) {
                self.listeners.add(listener);
                return {
                  remove() {
                    self.listeners.delete(listener);
                  },
                };
              },
              getInitialURL() {
                return Promise.resolve(null);
              },
            },
          },
        },
      },
      plugin: { id: MANAGER_URL },
      plugins: {
        plugins: this.installed,
        installPlugin(id: string, enabled: boolean) {
          self.opCount += 1;
          self.installed[id] = { enabled, manifest: MANIFESTS[id] ?? { name: id } };
          return Promise.resolve();
        },
        fetchPlugin(_id: string) {
          self.opCount += 1;
          return Promise.resolve();
        },
        startPlugin(id: string) {
          self.opCount += 1;
          if (self.installed[id]) self.installed[id]!.enabled = true;
          return Promise.resolve();
        },
        stopPlugin(id: string, persist = true) {
          self.opCount += 1;
          if (persist && self.installed[id]) self.installed[id]!.enabled = false;
        },
        removePlugin(id: string) {
          self.opCount += 1;
          delete self.installed[id];
          return Promise.resolve();
        },
      },
      ui: { toasts: { showToast() {} } },
    };

    const factory = Function('vendetta', `return ${this.source}`);
    this.plugin = factory(vendetta) as { onLoad(): void; onUnload(): void };
    this.plugin.onLoad();
    this.loaded = true;
  }

  async close(): Promise<void> {
    this.plugin?.onUnload();
    delete (globalThis as Record<string, unknown>).__discordPluginManagerBridgeState;
    globalThis.fetch = this.originalFetch;
    if (this.root) {
      await rm(this.root, { recursive: true, force: true });
    }
  }

  private matchingExpectedIds(name: string, source: string): string[] {
    const out: string[] = [];
    for (const [id, entry] of this.expected.entries()) {
      if (id === source || (name !== '' && entry.name === name)) {
        out.push(id);
      }
    }
    return out;
  }

  private applyModel(action: BridgeAction): void {
    this.expectedOk = null;
    this.expectedRestartRequired = false;
    if (!this.loaded) return;

    if (action.op === 'status') {
      this.expectedOk = true;
      return;
    }
    if (action.op === 'install' || action.op === 'reinstall') {
      if (!action.source.startsWith('https://') || !action.confirm) {
        this.expectedOk = false;
        return;
      }
      for (const former of action.formerNames) {
        const formerIds = this.matchingExpectedIds(former, '');
        if (formerIds.includes(MANAGER_URL)) {
          this.expectedOk = false;
          return;
        }
        for (const id of formerIds) this.expected.delete(id);
      }
      const duplicates = this.matchingExpectedIds(action.name, action.source).filter((id) => id !== action.source);
      if (duplicates.includes(MANAGER_URL)) {
        this.expectedOk = false;
        return;
      }
      for (const id of duplicates) this.expected.delete(id);

      const existing = this.expected.get(action.source);
      if (action.op === 'install') {
        if (!existing) {
          this.expected.set(action.source, {
            name: MANIFESTS[action.source]?.name ?? action.source,
            enabled: true,
          });
        }
        this.expectedOk = true;
        return;
      }

      if (!existing) {
        this.expected.set(action.source, {
          name: MANIFESTS[action.source]?.name ?? action.source,
          enabled: true,
        });
      } else if (action.source === MANAGER_URL) {
        this.expectedRestartRequired = true;
      } else {
        existing.enabled = true;
      }
      this.expectedOk = true;
      return;
    }

    if (action.op === 'uninstall') {
      const ids = this.matchingExpectedIds(action.name, action.source);
      for (const id of ids) {
        if (id === MANAGER_URL) {
          this.expectedOk = false;
          return;
        }
        this.expected.delete(id);
      }
      this.expectedOk = true;
      return;
    }

    if (action.op === 'setEnabled') {
      const ids = this.matchingExpectedIds(action.name, action.source);
      if (ids.length === 0) {
        this.expectedOk = false;
        return;
      }
      for (const id of ids) {
        const entry = this.expected.get(id);
        if (entry) entry.enabled = action.enabled;
      }
      this.expectedOk = true;
    }
  }

  private async dispatchUrl(url: string, requestId: string | null): Promise<BridgeReport | null> {
    for (const listener of [...this.listeners]) {
      listener({ url });
    }
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    return requestId ? (this.reports.get(requestId) ?? null) : null;
  }

  async step(action: BridgeAction): Promise<BridgeSnapshot> {
    this.lastAction = action;
    this.lastReport = null;
    this.expectedOk = null;
    this.expectedRestartRequired = false;
    const opsBefore = this.opCount;
    const reportsBefore = this.reportCount;

    if (action.op === 'lifecycle') {
      if (action.kind === 'unload') {
        this.plugin?.onUnload();
        this.loaded = false;
      } else {
        this.plugin?.onLoad();
        this.loaded = true;
      }
      this.lastOpDelta = this.opCount - opsBefore;
      this.lastReportDelta = this.reportCount - reportsBefore;
      return this.snapshot();
    }

    if (action.op === 'replayLast') {
      if (this.lastUrl && this.loaded) {
        if (this.plant) {
          const st = (globalThis as Record<string, unknown>).__discordPluginManagerBridgeState as
            | { handled: Record<string, boolean> }
            | undefined;
          if (st) st.handled = Object.create(null);
        }
        await this.dispatchUrl(this.lastUrl, null);
      }
      this.lastOpDelta = this.opCount - opsBefore;
      this.lastReportDelta = this.reportCount - reportsBefore;
      return this.snapshot();
    }

    if (action.op === 'badToken') {
      const link = new URL(`${BRIDGE_SCHEME}//${BRIDGE_HOST}`);
      link.searchParams.set('token', 'b'.repeat(64));
      link.searchParams.set('request', `bad-${++this.seq}`);
      link.searchParams.set('action', 'uninstall');
      link.searchParams.set('name', 'Alpha');
      link.searchParams.set('callback', 'https://callback.example/result');
      this.lastReport = await this.dispatchUrl(link.toString(), `bad-${this.seq}`);
      this.lastOpDelta = this.opCount - opsBefore;
      this.lastReportDelta = this.reportCount - reportsBefore;
      return this.snapshot();
    }

    const reqId = `req-${++this.seq}`;
    const link = new URL(`${BRIDGE_SCHEME}//${BRIDGE_HOST}`);
    link.searchParams.set('token', TEST_TOKEN);
    link.searchParams.set('request', reqId);
    link.searchParams.set('callback', 'https://callback.example/result');

    if (action.op === 'status') {
      link.searchParams.set('action', 'status');
    } else if (action.op === 'install' || action.op === 'reinstall') {
      this.confirmNext = action.confirm;
      link.searchParams.set('action', action.op);
      if (action.name) link.searchParams.set('name', action.name);
      if (action.source) link.searchParams.set('source', action.source);
      if (action.formerNames.length) {
        link.searchParams.set('formerNames', JSON.stringify(action.formerNames));
      }
    } else if (action.op === 'uninstall') {
      link.searchParams.set('action', 'uninstall');
      if (action.name) link.searchParams.set('name', action.name);
      if (action.source) link.searchParams.set('source', action.source);
    } else if (action.op === 'setEnabled') {
      link.searchParams.set('action', 'set-enabled');
      if (action.name) link.searchParams.set('name', action.name);
      if (action.source) link.searchParams.set('source', action.source);
      link.searchParams.set('enabled', String(action.enabled));
    }

    const urlStr = link.toString();
    if (this.loaded) {
      this.lastUrl = urlStr;
    }
    this.applyModel(action);
    this.lastReport = await this.dispatchUrl(urlStr, reqId);
    this.lastOpDelta = this.opCount - opsBefore;
    this.lastReportDelta = this.reportCount - reportsBefore;
    return this.snapshot();
  }

  snapshot(): BridgeSnapshot {
    const summary = Object.entries(this.installed)
      .map(([id, entry]) => ({ id, name: entry.manifest.name, enabled: entry.enabled === true }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const counts = new Map<string, number>();
    for (const item of summary) {
      counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
    }
    const duplicateNames = [...counts.entries()].filter(([, n]) => n > 1).map(([name]) => name);
    return {
      managerPresent: Boolean(this.installed[MANAGER_URL]),
      activeListeners: this.listeners.size,
      loaded: this.loaded,
      installedSummary: summary,
      expectedSummary: summarize(this.expected),
      duplicateNames,
      lastReport: this.lastReport,
      lastAction: this.lastAction,
      opCountDelta: this.lastOpDelta,
      reportCountDelta: this.lastReportDelta,
      expectedOk: this.expectedOk,
      expectedRestartRequired: this.expectedRestartRequired,
    };
  }
}

const bridgeVmHost = host<BridgeVmHost, BridgeAction, BridgeSnapshot, BridgeSnapshot>({
  async open(ctx) {
    const h = new BridgeVmHost(ctx.bug === 'replay-executes-twice');
    await h.init();
    return h;
  },
  act(h, action) {
    return h.step(action);
  },
  observe(h) {
    return h.snapshot();
  },
  close: (h) => h.close(),
});

export const bridgeVmSuite = test<BridgeAction, undefined, { bridge: typeof bridgeVmHost }>({
  id: 'dpi-manager-bridge-vm',
  bug: 'replay-executes-twice',
  maxSteps: 18,
  hosts: { bridge: bridgeVmHost },
  choices(): Choice<BridgeAction>[] {
    return [
      choice<BridgeAction>({ op: 'install', name: 'Alpha', source: ALPHA_V1_URL, formerNames: ['AlphaOld'], confirm: true }),
      choice<BridgeAction>({ op: 'install', name: 'Alpha', source: ALPHA_V2_URL, formerNames: ['AlphaOld'], confirm: true }),
      choice<BridgeAction>({ op: 'install', name: 'Alpha', source: ALPHA_V2_URL, formerNames: ['AlphaOld'], confirm: false }),
      choice<BridgeAction>({ op: 'install', name: 'Beta', source: BETA_URL, formerNames: [], confirm: true }),
      choice<BridgeAction>({ op: 'install', name: 'Bad', source: HTTP_URL, formerNames: [], confirm: true }),
      choice<BridgeAction>({ op: 'reinstall', name: 'Alpha', source: ALPHA_V2_URL, formerNames: ['AlphaOld'], confirm: true }),
      choice<BridgeAction>({ op: 'reinstall', name: 'Beta', source: BETA_URL, formerNames: [], confirm: false }),
      choice<BridgeAction>({ op: 'reinstall', name: BRIDGE_NAME, source: MANAGER_URL, formerNames: [], confirm: true }),
      choice<BridgeAction>({ op: 'uninstall', name: 'Alpha', source: '' }),
      choice<BridgeAction>({ op: 'uninstall', name: 'Beta', source: BETA_URL }),
      choice<BridgeAction>({ op: 'uninstall', name: BRIDGE_NAME, source: '' }),
      choice<BridgeAction>({ op: 'uninstall', name: '', source: MANAGER_URL }),
      choice<BridgeAction>({ op: 'setEnabled', name: 'Alpha', source: '', enabled: false }),
      choice<BridgeAction>({ op: 'setEnabled', name: 'Alpha', source: '', enabled: true }),
      choice<BridgeAction>({ op: 'setEnabled', name: 'Beta', source: '', enabled: false }),
      choice<BridgeAction>({ op: 'status' }),
      choice<BridgeAction>({ op: 'replayLast' }),
      choice<BridgeAction>({ op: 'badToken' }),
      choice<BridgeAction>({ op: 'lifecycle', kind: 'reload' }),
      choice<BridgeAction>({ op: 'lifecycle', kind: 'unload' }),
    ];
  },
  act(w, action) {
    w.hosts.bridge.send(action);
  },
  check(w) {
    const snap = w.snapshots.bridge;
    assert(snap.managerPresent, 'bridge-cannot-remove-itself');
    expect(snap.activeListeners, 'listener-count-matches-lifecycle').toEqual(snap.loaded ? 1 : 0);
    expect(snap.duplicateNames, 'no-duplicate-plugin-names').toEqual([]);
    expect(snap.installedSummary, 'installed-plugins-match-reference-model').toEqual(snap.expectedSummary);

    const act = snap.lastAction;
    if (!act) return;
    if (act.op === 'badToken') {
      expect(snap.opCountDelta, 'bad-token-has-no-side-effects').toEqual(0);
      expect(snap.reportCountDelta, 'bad-token-sends-no-report').toEqual(0);
      return;
    }
    if (act.op === 'replayLast') {
      expect(snap.opCountDelta, 'replayed-request-id-has-no-side-effects').toEqual(0);
      expect(snap.reportCountDelta, 'replayed-request-sends-no-report').toEqual(0);
      return;
    }
    if (act.op === 'lifecycle') {
      return;
    }
    if (!snap.loaded) {
      expect(snap.opCountDelta, 'unloaded-bridge-has-no-side-effects').toEqual(0);
      expect(snap.reportCountDelta, 'unloaded-bridge-sends-no-report').toEqual(0);
      return;
    }

    expect(snap.reportCountDelta, 'loaded-authenticated-request-delivers-one-report').toEqual(1);
    assert(snap.lastReport !== null, 'loaded-authenticated-request-sends-report');
    assert(snap.expectedOk !== null, 'model-defined-expected-ok');
    expect(snap.lastReport.ok, 'report-ok-matches-reference-model').toEqual(snap.expectedOk);
    if (snap.expectedRestartRequired) {
      expect(snap.lastReport.restartRequired, 'self-reinstall-requires-restart').toEqual(true);
    }
    if (act.op === 'status') {
      expect(snap.lastReport.bridgeVersion, 'status-reports-bridge-version').toEqual(BRIDGE_VERSION);
      const reported = [...(snap.lastReport.plugins ?? [])].sort((a, b) => a.id.localeCompare(b.id));
      expect(reported, 'status-matches-reference-model').toEqual(snap.expectedSummary);
    }
    if ((act.op === 'install' || act.op === 'reinstall') && !act.confirm) {
      expect(snap.opCountDelta, 'cancelled-install-makes-zero-mutations').toEqual(0);
    }
    if (act.op === 'install' && act.source === HTTP_URL) {
      expect(snap.opCountDelta, 'non-https-source-makes-zero-mutations').toEqual(0);
    }
  },
});

type FsAction =
  | { op: 'build'; operation: 'install' | 'reinstall' | 'uninstall'; target: 'alpha' | 'beta' | 'both' }
  | { op: 'configure'; operation: 'enable' | 'disable' | 'uninstall'; target: 'alpha' | 'beta' }
  | { op: 'ensureToken' };

interface FsSnapshot {
  unrelatedDirPreserved: boolean;
  unrelatedSettingPreserved: boolean;
  alphaCustomOptionPreserved: boolean;
  dirsMatchModel: boolean;
  settingsMatchModel: boolean;
  concurrentOrderValid: boolean;
  tokenValid: boolean;
  tokenStable: boolean;
  noTempFilesLeft: boolean;
  concurrentError: string | null;
}

const ALPHA_PLUGIN = {
  name: 'AlphaPlugin',
  directory: 'alphaPlugin.vesktop',
  renamedFrom: [{ name: 'LegacyAlpha', directory: 'legacyAlpha.vesktop' }],
};
const BETA_PLUGIN = {
  name: 'BetaPlugin',
  directory: 'betaPlugin.vesktop',
  renamedFrom: [],
};

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

class VencordFsHost {
  root = '';
  workspace = '';
  settingsFile = '';
  tokenFile = '';
  readonly repos = new Map<string, string>();
  readonly plant: boolean;
  installedDirs = new Set<string>(['unrelated']);
  settingsModel: Record<string, { enabled: boolean; custom?: string }> = {
    AlphaPlugin: { enabled: false, custom: 'keep-me' },
    LegacyAlpha: { enabled: true },
    Unrelated: { enabled: true },
  };
  seenToken: string | null = null;
  tokenStable = true;
  concurrentOrderValid = true;
  concurrentError: string | null = null;

  constructor(plant: boolean) {
    this.plant = plant;
  }

  async init(): Promise<void> {
    this.root = await mkdtemp(resolve(tmpdir(), 'dpi-tear-fs-'));
    this.workspace = resolve(this.root, 'VencordWorkspace');
    this.settingsFile = resolve(this.root, 'settings', 'settings.json');
    this.tokenFile = resolve(this.root, 'config', 'settings.json');

    for (const plugin of [ALPHA_PLUGIN, BETA_PLUGIN]) {
      const repoDir = resolve(this.root, 'repos', plugin.name);
      await mkdir(resolve(repoDir, 'common'), { recursive: true });
      await mkdir(resolve(repoDir, 'vencord'), { recursive: true });
      await writeFile(resolve(repoDir, 'index.ts'), `export default "${plugin.name}";`);
      await writeFile(resolve(repoDir, 'common', 'shared.ts'), 'export const v = 1;');
      await writeFile(resolve(repoDir, 'vencord', 'index.tsx'), 'export default {};');
      this.repos.set(plugin.name, repoDir);
    }

    const userplugins = resolve(this.workspace, 'src', 'userplugins');
    await mkdir(resolve(userplugins, 'unrelated'), { recursive: true });
    await writeFile(resolve(userplugins, 'unrelated', 'index.ts'), 'preserve');
    await mkdir(resolve(userplugins, 'legacyAlpha.vesktop'), { recursive: true });
    await writeFile(resolve(userplugins, 'legacyAlpha.vesktop', 'index.ts'), 'legacy');
    this.installedDirs.add('legacyAlpha.vesktop');

    await mkdir(resolve(this.root, 'settings'), { recursive: true });
    await writeFile(
      this.settingsFile,
      JSON.stringify({ plugins: this.settingsModel, notifications: { timeout: 5000 } }),
    );
  }

  async close(): Promise<void> {
    if (this.root) {
      await rm(this.root, { recursive: true, force: true });
    }
  }

  private pick(target: 'alpha' | 'beta' | 'both') {
    if (target === 'alpha') return [ALPHA_PLUGIN];
    if (target === 'beta') return [BETA_PLUGIN];
    return [ALPHA_PLUGIN, BETA_PLUGIN];
  }

  private cloneSettings(
    src: Record<string, { enabled: boolean; custom?: string }>,
  ): Record<string, { enabled: boolean; custom?: string }> {
    return JSON.parse(JSON.stringify(src)) as Record<string, { enabled: boolean; custom?: string }>;
  }

  private applyConfigureModel(
    base: Record<string, { enabled: boolean; custom?: string }>,
    action: Extract<FsAction, { op: 'configure' }>,
  ): Record<string, { enabled: boolean; custom?: string }> {
    const next = this.cloneSettings(base);
    for (const p of this.pick(action.target)) {
      if (action.operation === 'uninstall') {
        delete next[p.name];
        for (const f of p.renamedFrom) delete next[f.name];
      } else {
        next[p.name] = {
          ...next[p.name],
          enabled: action.operation === 'enable',
        };
      }
    }
    return next;
  }

  private async runBuild(action: Extract<FsAction, { op: 'build' }>): Promise<void> {
    const plugins = this.pick(action.target);
    await buildVencordPlugins(this.workspace, action.operation, plugins, this.repos, {
      run: async () => {},
    });
    if (action.operation === 'uninstall') {
      for (const p of plugins) {
        this.installedDirs.delete(p.directory);
        for (const f of p.renamedFrom) this.installedDirs.delete(f.directory);
      }
      if (this.plant) {
        await rm(resolve(this.workspace, 'src', 'userplugins', 'unrelated'), { recursive: true, force: true });
      }
    } else {
      for (const p of plugins) {
        for (const f of p.renamedFrom) this.installedDirs.delete(f.directory);
        this.installedDirs.add(p.directory);
      }
    }
  }

  private async runToken(): Promise<void> {
    const [t1, t2] = await Promise.all([getBridgeToken(this.tokenFile), getBridgeToken(this.tokenFile)]);
    if (t1 !== t2) this.tokenStable = false;
    if (this.seenToken === null) this.seenToken = t1;
    else if (this.seenToken !== t1) this.tokenStable = false;
  }

  async runOne(action: FsAction): Promise<void> {
    if (action.op === 'ensureToken') {
      await this.runToken();
      return;
    }
    if (action.op === 'build') {
      await this.runBuild(action);
      return;
    }
    const plugins = this.pick(action.target);
    await configureVencordPlugins(['local'], plugins, action.operation, { file: this.settingsFile });
    this.settingsModel = this.applyConfigureModel(this.settingsModel, action);
  }

  async runBatch(actions: readonly FsAction[]): Promise<FsSnapshot[]> {
    const builds = actions.filter((a): a is Extract<FsAction, { op: 'build' }> => a.op === 'build');
    const configures = actions.filter((a): a is Extract<FsAction, { op: 'configure' }> => a.op === 'configure');
    const tokens = actions.filter((a) => a.op === 'ensureToken');
    const preSettings = this.cloneSettings(this.settingsModel);

    try {
      await Promise.all([
        (async () => {
          for (const b of builds) await this.runBuild(b);
        })(),
        ...configures.map((c) =>
          configureVencordPlugins(['local'], this.pick(c.target), c.operation, { file: this.settingsFile }),
        ),
        ...tokens.map(() => this.runToken()),
      ]);
    } catch (err) {
      this.concurrentError = err instanceof Error ? err.message : String(err);
    }

    if (configures.length === 1) {
      this.settingsModel = this.applyConfigureModel(preSettings, configures[0]!);
    } else if (configures.length === 2) {
      const [c1, c2] = configures as [Extract<FsAction, { op: 'configure' }>, Extract<FsAction, { op: 'configure' }>];
      const serialOrderings = [
        this.applyConfigureModel(this.applyConfigureModel(preSettings, c1), c2),
        this.applyConfigureModel(this.applyConfigureModel(preSettings, c2), c1),
      ];
      const disk = JSON.parse(await readFile(this.settingsFile, 'utf8')) as {
        plugins: Record<string, { enabled: boolean; custom?: string }>;
      };
      const diskNorm = JSON.stringify(Object.fromEntries(Object.entries(disk.plugins).sort()));
      const matched = serialOrderings.find(
        (cand) => JSON.stringify(Object.fromEntries(Object.entries(cand).sort())) === diskNorm,
      );
      if (matched) {
        this.settingsModel = matched;
      } else {
        this.concurrentOrderValid = false;
      }
    }

    const snap = await this.snapshot();
    return actions.map(() => snap);
  }

  async snapshot(): Promise<FsSnapshot> {
    const userplugins = resolve(this.workspace, 'src', 'userplugins');
    const actualDirs = new Set(await readdir(userplugins));
    const dirsMatchModel =
      actualDirs.size === this.installedDirs.size &&
      [...this.installedDirs].every((d) => actualDirs.has(d));

    const settingsRaw = JSON.parse(await readFile(this.settingsFile, 'utf8')) as {
      plugins: Record<string, { enabled: boolean; custom?: string }>;
      notifications?: { timeout: number };
    };
    const settingsMatchModel =
      JSON.stringify(Object.fromEntries(Object.entries(settingsRaw.plugins).sort())) ===
      JSON.stringify(Object.fromEntries(Object.entries(this.settingsModel).sort()));
    const alphaCustomOptionPreserved =
      this.settingsModel.AlphaPlugin?.custom === undefined ||
      settingsRaw.plugins.AlphaPlugin?.custom === 'keep-me';

    const settingsDirEntries = await readdir(resolve(this.root, 'settings'));
    const configDirExists = await pathExists(resolve(this.root, 'config'));
    const configDirEntries = configDirExists ? await readdir(resolve(this.root, 'config')) : [];
    const noTempFilesLeft =
      settingsDirEntries.every((f) => !f.includes('.tmp')) &&
      configDirEntries.every((f) => !f.includes('.tmp'));

    return {
      unrelatedDirPreserved: await pathExists(resolve(userplugins, 'unrelated', 'index.ts')),
      unrelatedSettingPreserved:
        settingsRaw.plugins.Unrelated?.enabled === true && settingsRaw.notifications?.timeout === 5000,
      alphaCustomOptionPreserved,
      dirsMatchModel,
      settingsMatchModel,
      concurrentOrderValid: this.concurrentOrderValid,
      tokenValid: this.seenToken === null || /^[a-f0-9]{64}$/.test(this.seenToken),
      tokenStable: this.tokenStable,
      noTempFilesLeft,
      concurrentError: this.concurrentError,
    };
  }
}

const vencordFsHost = host<VencordFsHost, FsAction, FsSnapshot, FsSnapshot>({
  async open(ctx) {
    const h = new VencordFsHost(ctx.bug === 'delete-unrelated-plugin');
    await h.init();
    return h;
  },
  async act(h, action) {
    try {
      await h.runOne(action);
    } catch (err) {
      h.concurrentError = err instanceof Error ? err.message : String(err);
    }
    return h.snapshot();
  },
  async round(h, actions) {
    return h.runBatch(actions);
  },
  observe(h) {
    return h.snapshot();
  },
  close: (h) => h.close(),
});

export const vencordFsSuite = test<FsAction, undefined, { fs: typeof vencordFsHost }>({
  id: 'dpi-vencord-filesystem-lifecycle',
  bug: 'delete-unrelated-plugin',
  maxSteps: 14,
  concurrency: 2,
  hosts: { fs: vencordFsHost },
  choices(): Choice<FsAction>[] {
    return [
      choice<FsAction>({ op: 'build', operation: 'install', target: 'alpha' }),
      choice<FsAction>({ op: 'build', operation: 'reinstall', target: 'alpha' }),
      choice<FsAction>({ op: 'build', operation: 'uninstall', target: 'alpha' }),
      choice<FsAction>({ op: 'build', operation: 'install', target: 'beta' }),
      choice<FsAction>({ op: 'build', operation: 'uninstall', target: 'beta' }),
      choice<FsAction>({ op: 'build', operation: 'install', target: 'both' }),
      choice<FsAction>({ op: 'configure', operation: 'enable', target: 'alpha' }),
      choice<FsAction>({ op: 'configure', operation: 'disable', target: 'alpha' }),
      choice<FsAction>({ op: 'configure', operation: 'uninstall', target: 'alpha' }),
      choice<FsAction>({ op: 'configure', operation: 'enable', target: 'beta' }),
      choice<FsAction>({ op: 'configure', operation: 'disable', target: 'beta' }),
      choice<FsAction>({ op: 'configure', operation: 'uninstall', target: 'beta' }),
      choice<FsAction>({ op: 'ensureToken' }),
    ];
  },
  act(w, action) {
    w.hosts.fs.send(action);
  },
  check(w) {
    const snap = w.snapshots.fs;
    expect(snap.concurrentError, 'no-concurrent-filesystem-errors').toEqual(null);
    assert(snap.concurrentOrderValid, 'concurrent-configure-is-serializable');
    assert(snap.unrelatedDirPreserved, 'unrelated-userplugin-dir-preserved');
    assert(snap.unrelatedSettingPreserved, 'unrelated-settings-preserved');
    assert(snap.alphaCustomOptionPreserved, 'plugin-custom-options-preserved');
    assert(snap.dirsMatchModel, 'userplugin-directories-match-model');
    assert(snap.settingsMatchModel, 'settings-json-matches-model');
    assert(snap.tokenValid, 'bridge-token-is-64-hex-chars');
    assert(snap.tokenStable, 'concurrent-bridge-token-converges');
    assert(snap.noTempFilesLeft, 'no-stale-temp-files-left');
  },
});

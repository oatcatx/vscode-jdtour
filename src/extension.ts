import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";

const CONFIG_SECTION = "jdtour";
const DEFAULT_LINK_NAME = "jdtour";
const STANDARD_OUTPUT_DIR = "target";
const CMD_CONFIGURE = "jdtour.configure";
const CMD_STATUS = "jdtour.status";

interface RedhatJavaApi {
  serverMode?: string;
  serverReady?: () => Promise<boolean>;
  onDidServerModeChange?: vscode.Event<string>;
  onDidProjectsImport?: vscode.Event<vscode.Uri[]>;
  onDidClasspathUpdate?: vscode.Event<vscode.Uri>;
}

export interface DirectoryStats {
  exists: boolean;
  files: number;
  bytes: number;
  outputDirs: string[];
}

export interface ConfigureResult {
  directory: string;
  cacheRoot: string;
  total: number;
  active: number;
  updated: string[];
  conflicts: string[];
  message: string;
}

export interface ModuleStatus {
  name: string;
  state: "active" | "standard" | "partial" | "other";
  linked: boolean;
  defaultOutput: string;
  sourceOutputs: string[];
  physicalLocation: string;
}

interface RawStatusResult {
  directory: string;
  cacheRoot: string;
  total: number;
  active: number;
  standard: number;
  partial: number;
  other: number;
  modules: ModuleStatus[];
}

export interface StatusInfo {
  enabled: boolean;
  linkName: string;
  cacheRoot: string;
  cacheStats: DirectoryStats;
  effective: boolean;
  serverMode: string;
  total: number;
  active: number;
  standard: number;
  partial: number;
  other: number;
  modules: ModuleStatus[];
  summary: string;
}

export interface ToggleActionResult {
  enabled: boolean;
  linkName?: string;
  directory?: string;
  cacheRoot?: string;
  result: ConfigureResult | null;
}

export interface CleanResult {
  cacheRoot: string;
  filesRemoved: number;
  bytesFreed: number;
}

export interface JdtourApi {
  status: () => Promise<StatusInfo>;
  getStatus: () => Promise<StatusInfo>;
  apply: () => Promise<ToggleActionResult>;
  reset: () => Promise<ToggleActionResult>;
  clean: () => Promise<CleanResult>;
  toggle: () => Promise<ToggleActionResult>;
}

interface StatusBarState {
  enabled?: boolean;
  linkName?: string;
  serverMode?: string;
  total?: number;
  active?: number;
}

function getWorkspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => folder.uri.fsPath);
}

function isEnabled(): boolean {
  return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>("enabled", true);
}

function getLinkName(): string {
  const setting = vscode.workspace.getConfiguration(CONFIG_SECTION).inspect<string>("linkName");
  const value = setting?.workspaceValue ?? setting?.globalValue ?? setting?.defaultValue ?? DEFAULT_LINK_NAME;
  return String(value || DEFAULT_LINK_NAME).trim();
}

function getCacheRoot(context: vscode.ExtensionContext): string {
  const baseUri = context.storageUri ?? context.globalStorageUri;
  if (!baseUri || baseUri.scheme !== "file") {
    return "";
  }
  return path.join(baseUri.fsPath, "targets");
}

function getConfigTarget(): vscode.ConfigurationTarget {
  return (vscode.workspace.workspaceFolders ?? []).length > 0
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function getDirectoryStats(dirPath: string): Promise<DirectoryStats> {
  if (!dirPath) return { exists: false, files: 0, bytes: 0, outputDirs: [] };
  try {
    await fs.promises.access(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { exists: false, files: 0, bytes: 0, outputDirs: [] };
    }
    throw error;
  }

  let files = 0;
  let bytes = 0;
  const outputDirs: string[] = [];

  async function walk(current: string): Promise<void> {
    const items = await fs.promises.readdir(current, { withFileTypes: true });
    let hasOutputChild = false;
    for (const item of items) {
      const full = path.join(current, item.name);
      if (item.isDirectory()) {
        if (item.name === "classes" || item.name === "test-classes") {
          hasOutputChild = true;
        }
        await walk(full);
      } else if (item.isFile()) {
        const stat = await fs.promises.stat(full);
        files++;
        bytes += stat.size;
      }
    }
    if (hasOutputChild) {
      outputDirs.push(current);
    }
  }

  await walk(dirPath);
  return { exists: true, files, bytes, outputDirs };
}

export function activate(context: vscode.ExtensionContext): JdtourApi {
  const output = vscode.window.createOutputChannel("JDTour");
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = "jdtour.status";
  context.subscriptions.push(output, statusBar);

  let javaApi: RedhatJavaApi | null = null;
  let javaListenersAttached = false;
  let syncTimer: NodeJS.Timeout | null = null;
  let suppressClasspathEventsUntil = 0;
  let internalConfigUpdates = 0;
  let workQueue: Promise<void> = Promise.resolve();

  function log(message: string): void {
    const time = new Date().toLocaleTimeString();
    output.appendLine(`[${time}] ${message}`);
  }

  function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = workQueue.then(fn, fn);
    workQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function isStandardMode(api: RedhatJavaApi | null): boolean {
    if (!api) return false;
    return !api.serverMode || api.serverMode === "Standard";
  }

  async function ensureJavaApi(): Promise<RedhatJavaApi | null> {
    if (javaApi) return javaApi;
    const javaExt = vscode.extensions.getExtension<RedhatJavaApi>("redhat.java");
    if (!javaExt) return null;
    const api = javaExt.isActive ? javaExt.exports : await javaExt.activate();
    if (!api) return null;
    if (typeof api.serverReady === "function") {
      await api.serverReady();
    }
    javaApi = api;
    attachJavaListeners(api);
    return api;
  }

  function attachJavaListeners(api: RedhatJavaApi): void {
    if (javaListenersAttached) return;
    javaListenersAttached = true;

    if (typeof api.onDidServerModeChange === "function") {
      context.subscriptions.push(
        api.onDidServerModeChange((mode) => {
          log(`Java server mode changed: ${mode}`);
          if (mode === "Standard") {
            scheduleSync("serverMode", 300);
          } else {
            updateStatusBar({
              enabled: isEnabled(),
              linkName: getLinkName(),
              serverMode: mode,
              total: 0,
              active: 0,
            });
          }
        }),
      );
    }

    if (typeof api.onDidProjectsImport === "function") {
      context.subscriptions.push(
        api.onDidProjectsImport(() => {
          scheduleSync("projectsImport", 400);
        }),
      );
    }

    if (typeof api.onDidClasspathUpdate === "function") {
      context.subscriptions.push(
        api.onDidClasspathUpdate(() => {
          if (Date.now() < suppressClasspathEventsUntil) return;
          scheduleSync("classpathUpdate", 600);
        }),
      );
    }
  }

  function updateStatusBar(info?: StatusBarState): void {
    const roots = getWorkspaceRoots();
    if (!roots.length) {
      statusBar.hide();
      return;
    }

    const enabled = info?.enabled ?? isEnabled();
    const linkName = info?.linkName ?? getLinkName();
    const serverMode = info?.serverMode ?? javaApi?.serverMode ?? "Standard";
    const total = info?.total ?? 0;
    const active = info?.active ?? 0;
    const cacheRoot = getCacheRoot(context);
    const label = linkName === DEFAULT_LINK_NAME ? "JDTour" : `JDTour: ${linkName}`;

    if (serverMode && serverMode !== "Standard") {
      statusBar.text = `$(sync) JDTour (${serverMode})`;
      statusBar.tooltip = `JDTour is waiting for Java Language Server Standard mode (current: ${serverMode}). Click to view status.`;
      statusBar.show();
      return;
    }

    if (total === 0 && info && info.total !== undefined) {
      statusBar.hide();
      return;
    }

    if (!enabled) {
      statusBar.text = "$(circle-slash) JDTour (off)";
      statusBar.tooltip = `JDTour is disabled (using Maven ${STANDARD_OUTPUT_DIR}/). Click to inspect status.`;
      statusBar.show();
      return;
    }

    if (total > 0 && active === total) {
      statusBar.text = `$(folder-active) ${label}`;
      statusBar.tooltip = `JDTour active on ${active}/${total} Maven module(s) (${linkName}).\nCache: ${cacheRoot}\nClick to view details.`;
    } else if (total > 0) {
      statusBar.text = `$(warning) ${label} (${active}/${total})`;
      statusBar.tooltip = `JDTour enabled (${linkName}), active on ${active}/${total} Maven module(s).\nCache: ${cacheRoot}\nClick to view details.`;
    } else {
      statusBar.text = `$(folder) ${label}`;
      statusBar.tooltip = `JDTour enabled (${linkName}). Click to view status.`;
    }
    statusBar.show();
  }

  async function executeConfigure(
    directory: string,
    options: { silent?: boolean; reason?: string } = {},
  ): Promise<ConfigureResult | null> {
    const { silent = false, reason = "manual" } = options;
    return runSerialized(async () => {
      const roots = getWorkspaceRoots();
      if (!roots.length) {
        updateStatusBar({ total: 0 });
        return null;
      }

      const api = await ensureJavaApi();
      if (!api || !isStandardMode(api)) {
        const mode = api?.serverMode || "unavailable";
        log(`Skipped configure (${reason}): Java server mode is ${mode}.`);
        updateStatusBar({
          enabled: isEnabled(),
          linkName: getLinkName(),
          serverMode: mode,
          total: 0,
          active: 0,
        });
        if (!silent) {
          vscode.window.showWarningMessage(`JDTour: Java Language Server is not in Standard mode (current: ${mode}).`);
        }
        return null;
      }

      const restoring = directory === STANDARD_OUTPUT_DIR;
      const cacheRoot = restoring ? "" : getCacheRoot(context);
      if (!restoring && !cacheRoot) {
        throw new Error("VS Code workspace storage path is unavailable.");
      }

      suppressClasspathEventsUntil = Date.now() + 2000;
      const result = await vscode.commands.executeCommand<ConfigureResult>(
        "java.execute.workspaceCommand",
        CMD_CONFIGURE,
        directory,
        cacheRoot,
        ...roots,
      );
      const updated = Array.isArray(result?.updated) ? result.updated : [];
      const conflicts = Array.isArray(result?.conflicts) ? result.conflicts : [];
      if (updated.length > 0) {
        suppressClasspathEventsUntil = Date.now() + 1500;
      }

      const total = Number(result?.total ?? 0);
      const active = Number(result?.active ?? 0);
      const enabled = isEnabled();
      const linkName = getLinkName();

      if (updated.length > 0 || conflicts.length > 0 || !silent) {
        log(
          `[${reason}] Configured "${directory}"` +
            (cacheRoot ? ` -> ${cacheRoot}` : "") +
            `: updated ${updated.length}/${total} module(s)` +
            (updated.length ? ` (${updated.join(", ")})` : "") +
            (conflicts.length ? `; skipped conflicts: ${conflicts.join(", ")}` : "") +
            ".",
        );
      }

      if (conflicts.length > 0 && !silent) {
        vscode.window.showWarningMessage(
          `JDTour: Skipped ${conflicts.length} module(s) because a physical "${directory}" folder already exists: ${conflicts.join(", ")}. Change jdtour.linkName or remove the conflicting folder.`,
        );
      }

      updateStatusBar({
        enabled,
        linkName,
        serverMode: api.serverMode || "Standard",
        total,
        active: directory === linkName ? active : 0,
      });

      return result ?? null;
    });
  }

  async function queryStatus(): Promise<StatusInfo> {
    return runSerialized(async () => {
      const enabled = isEnabled();
      const linkName = getLinkName();
      const cacheRoot = getCacheRoot(context);
      const cacheStats = await getDirectoryStats(cacheRoot);
      const roots = getWorkspaceRoots();

      if (!roots.length) {
        return {
          enabled,
          linkName,
          cacheRoot,
          cacheStats,
          effective: false,
          serverMode: "no-workspace",
          total: 0,
          active: 0,
          standard: 0,
          partial: 0,
          other: 0,
          modules: [],
          summary: `JDTour: ${enabled ? "Enabled" : "Disabled"} (${linkName}) — No workspace folder open.`,
        };
      }

      const api = await ensureJavaApi();
      if (!api || !isStandardMode(api)) {
        const mode = api?.serverMode || "unavailable";
        const info: StatusInfo = {
          enabled,
          linkName,
          cacheRoot,
          cacheStats,
          effective: false,
          serverMode: mode,
          total: 0,
          active: 0,
          standard: 0,
          partial: 0,
          other: 0,
          modules: [],
          summary: `JDTour: ${enabled ? "Enabled" : "Disabled"} (${linkName}) — Java Language Server not ready (${mode}).`,
        };
        updateStatusBar(info);
        return info;
      }

      const raw = await vscode.commands.executeCommand<RawStatusResult>(
        "java.execute.workspaceCommand",
        CMD_STATUS,
        linkName,
        cacheRoot,
        ...roots,
      );

      const total = Number(raw?.total ?? 0);
      const active = Number(raw?.active ?? 0);
      const standard = Number(raw?.standard ?? 0);
      const partial = Number(raw?.partial ?? 0);
      const other = Number(raw?.other ?? 0);
      const modules = Array.isArray(raw?.modules) ? raw.modules : [];
      const effective = enabled && total > 0 && active === total;

      let detail: string;
      if (total === 0) {
        detail = "No Maven Java modules found in workspace.";
      } else if (enabled && active === total) {
        detail = `Active on ${active}/${total} Maven module(s) (cache: ${formatBytes(cacheStats.bytes)}).`;
      } else if (!enabled && standard === total) {
        detail = `${standard}/${total} Maven module(s) using standard ${STANDARD_OUTPUT_DIR}/ (cache: ${formatBytes(cacheStats.bytes)}).`;
      } else {
        detail =
          `${active}/${total} linked (${linkName}), ${standard}/${total} on ${STANDARD_OUTPUT_DIR}/` +
          (partial + other > 0 ? `, ${partial + other} partial/other` : "") +
          ` (cache: ${formatBytes(cacheStats.bytes)}).`;
      }

      const summary = `JDTour: ${enabled ? "Enabled" : "Disabled"} (${linkName}) — ${detail}`;
      const info: StatusInfo = {
        enabled,
        linkName,
        cacheRoot,
        cacheStats,
        effective,
        serverMode: api.serverMode || "Standard",
        total,
        active,
        standard,
        partial,
        other,
        modules,
        summary,
      };
      updateStatusBar(info);
      return info;
    });
  }

  function scheduleSync(reason: string, delayMs = 500): void {
    if (syncTimer) {
      clearTimeout(syncTimer);
    }
    syncTimer = setTimeout(async () => {
      syncTimer = null;
      try {
        if (isEnabled()) {
          await executeConfigure(getLinkName(), { silent: true, reason });
        } else {
          await queryStatus();
        }
      } catch (error) {
        log(`Auto sync (${reason}) failed: ${error}`);
      }
    }, delayMs);
  }

  async function setEnabledSetting(value: boolean): Promise<void> {
    internalConfigUpdates++;
    try {
      await vscode.workspace.getConfiguration(CONFIG_SECTION).update("enabled", value, getConfigTarget());
    } finally {
      setTimeout(() => {
        internalConfigUpdates = Math.max(0, internalConfigUpdates - 1);
      }, 200);
    }
  }

  async function applyOutputDirectory(): Promise<ToggleActionResult> {
    if (!isEnabled()) {
      await setEnabledSetting(true);
    }
    const linkName = getLinkName();
    const result = await executeConfigure(linkName, { silent: false, reason: "apply" });
    if (result) {
      const total = Number(result.total ?? 0);
      const active = Number(result.active ?? 0);
      const updated = Array.isArray(result.updated) ? result.updated : [];
      vscode.window.showInformationMessage(
        total === 0
          ? `JDTour enabled (${linkName}). No Maven Java modules found yet.`
          : `JDTour enabled (${linkName} -> workspaceStorage): ${active}/${total} module(s) active` +
              (updated.length ? ` (${updated.length} updated).` : " (already up to date)."),
      );
    }
    return { enabled: true, linkName, cacheRoot: getCacheRoot(context), result };
  }

  async function resetOutputDirectory(): Promise<ToggleActionResult> {
    if (isEnabled()) {
      await setEnabledSetting(false);
    }
    const result = await executeConfigure(STANDARD_OUTPUT_DIR, { silent: false, reason: "reset" });
    if (result) {
      const total = Number(result.total ?? 0);
      const active = Number(result.active ?? 0);
      const updated = Array.isArray(result.updated) ? result.updated : [];
      vscode.window.showInformationMessage(
        total === 0
          ? "JDTour reset (disabled)."
          : `JDTour reset: ${active}/${total} module(s) on ${STANDARD_OUTPUT_DIR}/` +
              (updated.length ? ` (${updated.length} restored).` : "."),
      );
    }
    return { enabled: false, directory: STANDARD_OUTPUT_DIR, result };
  }

  async function cleanOutputCache(): Promise<CleanResult> {
    return runSerialized(async () => {
      const cacheRoot = getCacheRoot(context);
      if (!cacheRoot) {
        vscode.window.showInformationMessage("JDTour: No workspace output cache directory configured.");
        return { cacheRoot: "", filesRemoved: 0, bytesFreed: 0 };
      }

      const before = await getDirectoryStats(cacheRoot);
      if (!before.exists || (before.files === 0 && before.outputDirs.length === 0)) {
        vscode.window.showInformationMessage("JDTour: Output cache is already empty.");
        return { cacheRoot, filesRemoved: 0, bytesFreed: 0 };
      }

      await fs.promises.rm(cacheRoot, { recursive: true, force: true });

      if (isEnabled() && before.outputDirs.length > 0) {
        for (const outDir of before.outputDirs) {
          await fs.promises.mkdir(path.join(outDir, "classes"), { recursive: true });
          await fs.promises.mkdir(path.join(outDir, "test-classes"), { recursive: true });
        }
      }

      log(`Cleaned output cache at ${cacheRoot}: removed ${before.files} file(s), freed ${formatBytes(before.bytes)}.`);
      vscode.window.showInformationMessage(
        `JDTour: Cleaned output cache (${before.files} file(s), ${formatBytes(before.bytes)} freed).`,
      );
      return { cacheRoot, filesRemoved: before.files, bytesFreed: before.bytes };
    });
  }

  async function toggleEnabled(): Promise<ToggleActionResult> {
    return isEnabled() ? resetOutputDirectory() : applyOutputDirectory();
  }

  async function showStatus(): Promise<StatusInfo> {
    const info = await queryStatus();
    output.appendLine("--- JDTour Status ---");
    output.appendLine(`Enabled: ${info.enabled}`);
    output.appendLine(`Linked folder name: ${info.linkName}`);
    output.appendLine(
      `Cache root: ${info.cacheRoot || "(none)"} (${info.cacheStats.files} files, ${formatBytes(info.cacheStats.bytes)})`,
    );
    output.appendLine(`Effective: ${info.effective}`);
    output.appendLine(`Java server mode: ${info.serverMode}`);
    output.appendLine(
      `Modules: total=${info.total}, active=${info.active}, standard=${info.standard}, partial=${info.partial}, other=${info.other}`,
    );
    for (const mod of info.modules) {
      const sources =
        Array.isArray(mod.sourceOutputs) && mod.sourceOutputs.length
          ? ` | sources: ${mod.sourceOutputs.join(", ")}`
          : "";
      const physical = mod.physicalLocation ? ` -> ${mod.physicalLocation}` : "";
      output.appendLine(`  - [${mod.state}] ${mod.name}: default=${mod.defaultOutput}${sources}${physical}`);
    }

    const actions = ["Show Details"];
    if (info.enabled && info.total > 0 && info.active < info.total) {
      actions.push("Apply Now");
    }
    if (info.cacheStats.files > 0) {
      actions.push("Clean Output Cache");
    }
    actions.push(info.enabled ? "Reset Output Directory" : "Apply Output Directory");

    const picked = await vscode.window.showInformationMessage(info.summary, ...actions);
    if (picked === "Show Details") {
      output.show(true);
    } else if (picked === "Apply Now" || picked === "Apply Output Directory") {
      await applyOutputDirectory();
    } else if (picked === "Reset Output Directory") {
      await resetOutputDirectory();
    } else if (picked === "Clean Output Cache") {
      await cleanOutputCache();
    }
    return info;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("jdtour.enable", async () => {
      try {
        return await applyOutputDirectory();
      } catch (error) {
        log(`Apply failed: ${error}`);
        vscode.window.showErrorMessage(`JDTour apply failed: ${error}`);
        return null;
      }
    }),
    vscode.commands.registerCommand("jdtour.reset", async () => {
      try {
        return await resetOutputDirectory();
      } catch (error) {
        log(`Reset failed: ${error}`);
        vscode.window.showErrorMessage(`JDTour reset failed: ${error}`);
        return null;
      }
    }),
    vscode.commands.registerCommand("jdtour.clean", async () => {
      try {
        return await cleanOutputCache();
      } catch (error) {
        log(`Clean output cache failed: ${error}`);
        vscode.window.showErrorMessage(`JDTour clean output cache failed: ${error}`);
        return null;
      }
    }),
    vscode.commands.registerCommand("jdtour.status", async () => {
      try {
        return await showStatus();
      } catch (error) {
        log(`Status failed: ${error}`);
        vscode.window.showErrorMessage(`JDTour status failed: ${error}`);
        return null;
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      scheduleSync("workspaceFolders", 500);
    }),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (internalConfigUpdates > 0) return;
      if (event.affectsConfiguration(`${CONFIG_SECTION}.enabled`)) {
        try {
          const enabled = isEnabled();
          await executeConfigure(enabled ? getLinkName() : STANDARD_OUTPUT_DIR, {
            silent: true,
            reason: "configEnabled",
          });
        } catch (error) {
          log(`Config enabled sync failed: ${error}`);
        }
      } else if (event.affectsConfiguration(`${CONFIG_SECTION}.linkName`)) {
        if (isEnabled()) {
          scheduleSync("configLinkName", 300);
        } else {
          updateStatusBar({
            enabled: false,
            linkName: getLinkName(),
          });
        }
      }
    }),
    {
      dispose() {
        if (syncTimer) {
          clearTimeout(syncTimer);
          syncTimer = null;
        }
      },
    },
  );

  // Auto-apply on startup without blocking extension activation.
  void (async () => {
    try {
      await ensureJavaApi();
      scheduleSync("startup", 300);
    } catch (error) {
      log(`Startup initialization failed: ${error}`);
    }
  })();

  return {
    status: queryStatus,
    getStatus: queryStatus,
    apply: applyOutputDirectory,
    reset: resetOutputDirectory,
    clean: cleanOutputCache,
    toggle: toggleEnabled,
  };
}

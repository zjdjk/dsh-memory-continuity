import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkDshNodeRequirement,
  classifyDshVersion,
  compareVersions,
  describeDshApi,
  detectDshVersion,
  evaluateCompatibility,
  parseVersion,
} from "../src/compat/runtime.ts";
import {
  findDshCli,
  defaultDatabasePath,
  resolveRegisteredWorkspaceRoot,
  targetDshNodeVersion,
} from "../src/diagnostics/environment.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("DSH compatibility boundary", () => {
  it("parses and orders prerelease versions like semver", () => {
    expect(parseVersion("0.2.1-rc.5")).toMatchObject({ major: 0, minor: 2, patch: 1 });
    expect(compareVersions("0.2.1-rc.5", "0.2.1")).toBeLessThan(0);
    expect(compareVersions("0.2.1-rc.5", "0.2.1-rc.4")).toBeGreaterThan(0);
    expect(compareVersions("0.3.0-rc.1", "0.2.1-rc.5")).toBeGreaterThan(0);
  });

  it("marks only real-desktop-tested DSH versions as tested", () => {
    expect(classifyDshVersion("0.2.1-rc.5").support).toBe("tested");
    expect(classifyDshVersion("0.2.2-rc.5").support).toBe("tested");
    expect(classifyDshVersion("0.2.3-alpha.3").support).toBe("tested");
    expect(classifyDshVersion("0.3.0-rc.5").support).toBe("tested");
    expect(classifyDshVersion("0.2.0").support).toBe("theoretical");
    expect(classifyDshVersion("0.1.7").support).toBe("theoretical");
    expect(classifyDshVersion("0.1.6").support).toBe("unsupported");
    expect(classifyDshVersion("0.2.3-alpha.4").support).toBe("theoretical");
    expect(classifyDshVersion("0.3.0-rc.1").support).toBe("theoretical");
    expect(classifyDshVersion("0.4.0-alpha.1").support).toBe("unsupported");
    expect(classifyDshVersion(null).support).toBe("unknown");
  });

  it("blocks unsupported Node or DSH versions and accepts the tested pair", () => {
    expect(evaluateCompatibility({
      nodeVersion: "20.0.0",
      dshVersion: "0.2.1-rc.5",
    }).status).toBe("unsupported");
    expect(evaluateCompatibility({
      nodeVersion: "24.21.0",
      dshVersion: "0.2.1-rc.5",
    }).status).toBe("supported");
    expect(evaluateCompatibility({
      nodeVersion: "24.21.0",
      dshVersion: "0.3.0-rc.1",
    }).status).toBe("unsupported");
    expect(evaluateCompatibility({
      nodeVersion: "24.8.0",
      dshVersion: "0.2.2-rc.5",
    }).status).toBe("unsupported");
    expect(evaluateCompatibility({
      nodeVersion: "24.9.0",
      dshVersion: "0.2.2-rc.5",
    }).status).toBe("supported");
    expect(evaluateCompatibility({
      nodeVersion: "24.15.0",
      dshVersion: "0.2.3-alpha.4",
    }).status).toBe("unsupported");
    expect(evaluateCompatibility({
      nodeVersion: "24.15.0",
      dshVersion: "0.3.0-rc.5",
    }).status).toBe("unsupported");
    expect(evaluateCompatibility({
      nodeVersion: "24.22.3",
      dshVersion: "0.2.3-alpha.3",
    }).status).toBe("supported");
    expect(evaluateCompatibility({
      nodeVersion: "24.22.3",
      dshVersion: "0.3.0-rc.5",
    }).status).toBe("supported");
    expect(evaluateCompatibility({
      nodeVersion: "26.13.1",
      dshVersion: "0.3.0-rc.5",
    }).status).toBe("supported");
  });

  it("maps public interface generations without claiming real host verification", () => {
    expect(describeDshApi("0.2.1-rc.5")).toMatchObject({
      generation: "0.1.x-0.2.1",
      sessionRead: "snapshot-events",
      batchAppend: false,
      readonlyView: false,
    });
    expect(describeDshApi("0.2.2-rc.5")).toMatchObject({
      generation: "0.2.2",
      sessionRead: "snapshot-events",
      batchAppend: true,
      readonlyView: false,
    });
    expect(describeDshApi("0.2.3-alpha.4")).toMatchObject({
      generation: "0.2.3+",
      sessionRead: "async-read-events",
      batchAppend: true,
      readonlyView: true,
    });
    expect(describeDshApi("0.3.0-rc.5").sessionRead).toBe("async-read-events");
    expect(checkDshNodeRequirement("24.15.0", "0.3.0-rc.5").ok).toBe(false);
    expect(checkDshNodeRequirement("24.22.3", "0.3.0-rc.5").ok).toBe(true);
    expect(checkDshNodeRequirement("26.13.1", "0.3.0-rc.5").ok).toBe(true);
  });

  it("reads explicit and packaged version signals without private imports", () => {
    expect(detectDshVersion({ env: { DSH_VERSION: "0.2.1-rc.5" } })).toEqual({
      version: "0.2.1-rc.5",
      source: "DSH_VERSION",
    });
    expect(detectDshVersion({ env: { DSH_CLIENT_VERSION: "0.2.1-rc.5" } }).source).toBe("DSH_CLIENT_VERSION");
    const directory = mkdtempSync(join(tmpdir(), "dsh-cm-compat-"));
    cleanup.push(directory);
    mkdirSync(join(directory, "app", "dsh"), { recursive: true });
    writeFileSync(join(directory, "app", "dsh", "package.json"), JSON.stringify({
      name: "@deepseek-ai/dsh-desktop-runtime",
      version: "0.2.1-rc.5",
    }));
    const detected = detectDshVersion({ env: {}, resourcesPath: directory, argv: [process.execPath], execPath: process.execPath });
    expect(detected.version).toBe("0.2.1-rc.5");
    expect(detected.source).toContain("package.json");
  });

  it("prefers the bundled desktop CLI for the desktop profile", () => {
    const directory = mkdtempSync(join(tmpdir(), "dsh-cm-cli-"));
    cleanup.push(directory);
    const bin = join(directory, "runtime", "cli", "bin");
    mkdirSync(bin, { recursive: true });
    const desktopExecutable = process.platform === "win32" ? "dsh.cmd" : "dsh";
    writeFileSync(join(bin, desktopExecutable), "");
    const pathDirectory = join(directory, "path");
    mkdirSync(pathDirectory, { recursive: true });
    writeFileSync(join(pathDirectory, desktopExecutable), "");
    const env = {
      ...process.env,
      DSH_CLI: "",
      DSH_BIN: "",
      PATH: pathDirectory,
      DSH_DESKTOP_RESOURCES: join(directory, "runtime", ".."),
    } as NodeJS.ProcessEnv;
    // DSH_DESKTOP_RESOURCES points to resources; the runtime CLI lives below it.
    env.DSH_DESKTOP_RESOURCES = directory;
    const desktop = findDshCli(env, "desktop");
    expect(desktop?.source).toBe("desktop-install");
    expect(desktop?.path).toContain("runtime");
  });

  it("uses the bundled desktop runtime Node version for desktop compatibility checks", () => {
    const directory = mkdtempSync(join(tmpdir(), "dsh-cm-runtime-node-"));
    cleanup.push(directory);
    const bin = join(directory, "runtime", "cli", "bin");
    mkdirSync(bin, { recursive: true });
    const desktopExecutable = process.platform === "win32" ? "dsh.cmd" : "dsh";
    const desktopCli = join(bin, desktopExecutable);
    writeFileSync(desktopCli, "");
    writeFileSync(join(directory, "runtime", "versions.json"), JSON.stringify({
      schemaVersion: 1,
      node: "24.22.3",
      pnpm: "11.28.5",
    }));
    expect(targetDshNodeVersion("desktop", desktopCli, "24.15.0")).toBe("24.22.3");
    expect(targetDshNodeVersion("web", desktopCli, "24.15.0")).toBe("24.15.0");
    expect(targetDshNodeVersion("desktop", null, "24.15.0")).toBe("24.15.0");
    expect(targetDshNodeVersion("desktop", join(directory, "global", "dsh"), "24.15.0")).toBe("24.15.0");
  });

  it("honors DSH_HOME for the default database and workspace registry", () => {
    const home = mkdtempSync(join(tmpdir(), "dsh-cm-home-"));
    cleanup.push(home);
    mkdirSync(join(home, "storages"), { recursive: true });
    writeFileSync(join(home, "storages", "workspace.json"), JSON.stringify({
      tables: {
        workspaces: {
          root: { path: "C:/ws" },
          nested: { path: "C:/ws/project" },
        },
      },
    }));
    const env = { ...process.env, DSH_HOME: home, DSH_CONTEXT_MANAGER_DB: "" } as NodeJS.ProcessEnv;
    expect(defaultDatabasePath(env)).toBe(join(home, "dsh-memory-continuity", "context.db"));
    expect(resolveRegisteredWorkspaceRoot("c:\\ws\\project\\src", env)).toBe("C:/ws/project");
    expect(resolveRegisteredWorkspaceRoot("C:/ws2", env)).toBeNull();
  });
});

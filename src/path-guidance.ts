/** Locate an installed binary without modifying the shell or its startup files. */
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { InstallMode } from "./release-binary.js";

// Preserve the PATH helper API. The standalone release module must load without this file.
export {
  type InstallMode, type ShellKind, type GuidanceInput, SHELLS, detectShell, onPath, bashLoginFile,
  shellPathLine, quarantineNote, verifyCommand, verifyExpected, pathGuidance,
} from "./release-binary.js";

/** The npm global bin dir for a prefix: `<prefix>/bin`, or the prefix itself on Windows. */
export function npmGlobalBinDir(prefix: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? prefix : join(prefix, "bin");
}

/**
 * npm's global prefix: `npm_config_prefix` when npm set it for this process, else
 * `npm prefix -g` (offline, no update check, no debug log left in the user's npm cache).
 * Undefined when npm cannot answer. Not on Windows.
 */
export function npmGlobalPrefix(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  /** False under --dry-run, which may spawn nothing: then only the env answer is used. */
  allowSpawn = true,
): string | undefined {
  const fromEnv = env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  if (platform === "win32" || !allowSpawn) return undefined;
  try {
    const r = spawnSync("npm", ["prefix", "-g", "--offline", "--logs-max=0"], {
      env: { ...env, NPM_CONFIG_UPDATE_NOTIFIER: "false", NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false" },
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const out = typeof r.stdout === "string" ? r.stdout.trim() : "";
    return r.status === 0 && out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function runnable(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface InstallLocation {
  mode: InstallMode;
  binDir: string;
}

/**
 * Where `binary` was installed: the npm global bin dir (npm mode) first, then `~/.local/bin`
 * (the release asset layout). Read-only; undefined when it is in neither.
 */
export function detectInstallMode(
  binary: string,
  opts: { home?: string; npmPrefix?: string; platform?: NodeJS.Platform } = {},
): InstallLocation | undefined {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  if (opts.npmPrefix) {
    const npmBin = npmGlobalBinDir(opts.npmPrefix, platform);
    if (runnable(join(npmBin, binary))) return { mode: "npm", binDir: npmBin };
  }
  const local = join(home, ".local", "bin");
  if (runnable(join(local, binary))) return { mode: "asset", binDir: local };
  return undefined;
}

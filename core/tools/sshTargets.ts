// ssh-targets.yaml loader — ssh-run-command-tool.md.
// The targets file is the semantic overlay + allowlist for the
// ssh_run_command tool; connection truth stays in ~/.ssh/config (strict
// reference by Host alias, deliberately no inline connection data here).

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as YAML from "yaml";
import { getContinueGlobalPath } from "../util/paths";

export interface SshTarget {
  name: string;
  description: string;
  tags?: string[];
}

export interface SshTargetsResult {
  targets: SshTarget[];
  error?: string;
}

export function getSshTargetsFilePath(): string {
  return path.join(getContinueGlobalPath(), "ssh-targets.yaml");
}

const NAME_REGEX = /^[A-Za-z0-9._-]+$/;

export function loadSshTargets(): SshTargetsResult {
  const filePath = getSshTargetsFilePath();
  if (!fs.existsSync(filePath)) {
    return { targets: [] };
  }
  try {
    const parsed = YAML.parse(fs.readFileSync(filePath, "utf8"));
    const list = parsed?.targets;
    if (!Array.isArray(list)) {
      return {
        targets: [],
        error: `${filePath}: expected a top-level "targets" array`,
      };
    }
    const targets: SshTarget[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      const name = entry?.name;
      const description = entry?.description;
      if (typeof name !== "string" || !NAME_REGEX.test(name)) {
        return {
          targets: [],
          error: `${filePath}: targets[${i}].name must match ${NAME_REGEX}`,
        };
      }
      if (typeof description !== "string" || description.trim() === "") {
        return {
          targets: [],
          error: `${filePath}: targets[${i}].description is required`,
        };
      }
      if (seen.has(name)) {
        return {
          targets: [],
          error: `${filePath}: duplicate target name "${name}"`,
        };
      }
      seen.add(name);
      const tags = Array.isArray(entry?.tags)
        ? entry.tags.filter((t: unknown): t is string => typeof t === "string")
        : undefined;
      targets.push({ name, description: description.trim(), tags });
    }
    return { targets };
  } catch (e: any) {
    return { targets: [], error: `${filePath}: ${e?.message ?? String(e)}` };
  }
}

// Resolution marker for a target name against ~/.ssh/config. We deliberately
// do not parse ssh config ourselves; `ssh -G` resolves it locally (no
// connection). An effective hostname differing from the alias means a Host
// block with HostName matched; hostname == alias means no HostName directive
// (a Host block without HostName stays "no-hostname" — documented
// limitation). Best-effort only: this runs on every config load and must
// never break it, so any failure (missing ssh client, timeout) is "unknown".
export type SshHostResolution = "host-block" | "no-hostname" | "unknown";

export function getSshBinary(): string {
  return process.platform === "win32" ? "ssh.exe" : "ssh";
}

const SSH_G_TIMEOUT_MS = 3_000;

export async function resolveSshConfigHost(
  name: string,
): Promise<SshHostResolution> {
  return new Promise((resolve) => {
    try {
      execFile(
        getSshBinary(),
        ["-G", name],
        { timeout: SSH_G_TIMEOUT_MS },
        (error, stdout) => {
          if (error) {
            resolve("unknown");
            return;
          }
          const match = /^hostname[ \t]+(.+)$/im.exec(stdout);
          if (!match) {
            resolve("unknown");
            return;
          }
          resolve(
            match[1].trim().toLowerCase() === name.toLowerCase()
              ? "no-hostname"
              : "host-block",
          );
        },
      );
    } catch {
      resolve("unknown");
    }
  });
}

// ssh_run_command tool definition — ssh-run-command-tool.md.
// Built per config load: the description enumerates the targets from
// ssh-targets.yaml (names, descriptions, ssh-config resolution markers) so
// the model knows which machines exist and what they are for. The impl
// re-reads the file per call, so target changes take effect immediately even
// before the next config reload refreshes this description.

import { GetTool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";
import {
  getSshTargetsFilePath,
  loadSshTargets,
  resolveSshConfigHost,
  SshHostResolution,
} from "../sshTargets";

const RESOLUTION_NOTE: Record<SshHostResolution, string | null> = {
  "host-block": null,
  "no-hostname":
    "no HostName in ssh config — calls will fail unless the name is DNS-resolvable",
  unknown: "ssh config resolution unknown",
};

const OPERATIONAL_NOTES = `Commands run in a non-interactive remote shell without login profile (PATH may differ; use absolute paths when in doubt).\
 Use sudo -n for privilege elevation (passwordless sudo expected — it fails loudly otherwise).\
 Each call is a fresh connection with no state between calls.\
 Cancelling kills the local ssh client; without a PTY an already-started remote process may keep running.\
 For long-running commands (over ~3 minutes) do not wait in the foreground: start them remotely detached writing to a log file (e.g. nohup ... >/tmp/x.log 2>&1 &) and poll the log with tail in follow-up calls.\
 Only home targets — never route anything across the trust boundary.`;

async function buildTargetsSection(): Promise<{
  section: string;
  names: string[];
}> {
  const { targets, error } = loadSshTargets();
  if (error) {
    return {
      section: `The SSH targets file could not be loaded: ${error}`,
      names: [],
    };
  }
  if (targets.length === 0) {
    return {
      section: `No SSH targets are configured. Targets are declared in ${getSshTargetsFilePath()} (each entry references a Host alias from ~/.ssh/config).`,
      names: [],
    };
  }
  const lines = await Promise.all(
    targets.map(async (t) => {
      const resolution = await resolveSshConfigHost(t.name);
      const note = RESOLUTION_NOTE[resolution];
      const tags = t.tags?.length ? ` [${t.tags.join(", ")}]` : "";
      return `- ${t.name}${tags}: ${t.description}${note ? ` (${note})` : ""}`;
    }),
  );
  return {
    section: `Available targets:\n${lines.join("\n")}`,
    names: targets.map((t) => t.name),
  };
}

export const sshRunCommandTool: GetTool = async () => {
  const { section, names } = await buildTargetsSection();

  return {
    type: "function",
    displayTitle: "Run SSH Command",
    wouldLikeTo: "run the following command on {{{ target }}}:",
    isCurrently: "running the following command on {{{ target }}}:",
    hasAlready: "ran the following command on {{{ target }}}:",
    readonly: false,
    group: BUILT_IN_GROUP_NAME,
    function: {
      name: BuiltInToolNames.SshRunCommand,
      description: `Run a bash command on a remote machine over SSH. The command string is passed verbatim to the remote shell — no local shell quoting applies.\n${section}\n${OPERATIONAL_NOTES}`,
      parameters: {
        type: "object",
        required: ["target", "command"],
        properties: {
          target: {
            type: "string",
            ...(names.length > 0 ? { enum: names } : {}),
            description:
              "Target name from the SSH targets file (references a Host alias in ~/.ssh/config).",
          },
          command: {
            type: "string",
            description:
              "The bash command to run on the target. Passed verbatim to the remote shell.",
          },
          waitForCompletion: {
            type: "boolean",
            description:
              "Whether to wait for the command to complete before returning. Default is true. Set to false to run the command in the background.",
          },
        },
      },
    },
    systemMessageDescription: {
      prefix: `To run a bash command on a remote machine over SSH, use the ${BuiltInToolNames.SshRunCommand} tool.\n${section}\n${OPERATIONAL_NOTES}\nFor example, to list files in /tmp on a target, you could respond with:`,
      exampleArgs: [
        ["target", names[0] ?? "hostname"],
        ["command", "ls -la /tmp"],
      ],
    },
    defaultToolPolicy: "allowedWithPermission",
  };
};

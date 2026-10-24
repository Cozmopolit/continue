// ssh_run_command implementation — ssh-run-command-tool.md.
// Executes a bash command on a configured remote target via the system ssh
// client. The remote command travels as a single argv element (spawn args
// array, no local shell) — zero quoting layers between the model and the
// remote bash. Structure mirrors runTerminalCommandImpl (streaming, timeout
// escalation, background semantics, cancellation via processTerminalStates),
// minus the local-shell, working-directory and remote-workspace logic: the
// ssh client always runs on the extension host, next to ~/.continue and
// ~/.ssh.

import childProcess from "node:child_process";
import { ToolImpl } from ".";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import {
  isProcessBackgrounded,
  markProcessAsRunning,
  removeBackgroundedProcess,
  removeRunningProcess,
  updateProcessOutput,
} from "../../util/processTerminalStates";
import { getBooleanArg, getStringArg } from "../parseArgs";
import {
  getSshBinary,
  getSshTargetsFilePath,
  loadSshTargets,
} from "../sshTargets";
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  getDecodedOutput,
  sanitizeTerminalOutput,
} from "./runTerminalCommand";

const SSH_BASE_ARGS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-T"];

function errorItem(message: string) {
  return [
    {
      name: "Error",
      description: "ssh_run_command failed",
      content: message,
      status: message,
    },
  ];
}

export const sshRunCommandImpl: ToolImpl = async (args, extras) => {
  const target = getStringArg(args, "target");
  const command = getStringArg(args, "command");
  const waitForCompletion =
    getBooleanArg(args, "waitForCompletion", false) ?? true;

  // Loaded per call: target changes take effect without a config reload (the
  // tool description refreshes only on config load — ssh-run-command-tool.md).
  const { targets, error } = loadSshTargets();
  if (error) {
    return errorItem(`SSH targets file could not be loaded: ${error}`);
  }
  const names = targets.map((t) => t.name);
  if (!names.includes(target)) {
    return errorItem(
      names.length > 0
        ? `Unknown SSH target "${target}". Available targets: ${names.join(", ")}`
        : `Unknown SSH target "${target}" — no targets are configured in ${getSshTargetsFilePath()}.`,
    );
  }

  const toolCallId = extras.toolCallId || "";
  const sshArgs = [...SSH_BASE_ARGS, target, command];

  if (extras.onPartialOutput) {
    // Streaming path — mirrors runTerminalCommandImpl.
    return new Promise((resolve, reject) => {
      let terminalOutput = "";
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let sigkillTimeoutId: ReturnType<typeof setTimeout> | undefined;

      if (!waitForCompletion) {
        const status = "Command is running in the background...";
        extras.onPartialOutput?.({
          toolCallId,
          contextItems: [
            {
              name: "Terminal",
              description: "SSH command output",
              content: "",
              status: status,
            },
          ],
        });
      }

      const childProc = childProcess.spawn(getSshBinary(), sshArgs);

      if (toolCallId && waitForCompletion) {
        markProcessAsRunning(
          toolCallId,
          childProc,
          extras.onPartialOutput,
          terminalOutput,
        );
      }

      const isRunning = () =>
        childProc.exitCode === null && childProc.signalCode === null;

      if (waitForCompletion) {
        timeoutId = setTimeout(() => {
          if (isRunning()) {
            terminalOutput += "\n[Timeout: process killed after 5 minutes]\n";
            extras.onPartialOutput?.({
              toolCallId,
              contextItems: [
                {
                  name: "Terminal",
                  description: "SSH command output",
                  content: terminalOutput,
                  status: "Command timed out",
                },
              ],
            });
            childProc.kill("SIGTERM");
            sigkillTimeoutId = setTimeout(() => {
              if (isRunning()) {
                childProc.kill("SIGKILL");
              }
            }, 5_000);
          }
        }, DEFAULT_TOOL_TIMEOUT_MS);
      }

      childProc.stdout?.on("data", (data) => {
        if (isProcessBackgrounded(toolCallId)) return;
        terminalOutput += getDecodedOutput(data);
        if (toolCallId && waitForCompletion) {
          updateProcessOutput(toolCallId, terminalOutput);
        }
        extras.onPartialOutput?.({
          toolCallId,
          contextItems: [
            {
              name: "Terminal",
              description: "SSH command output",
              content: terminalOutput,
              status: waitForCompletion
                ? ""
                : "Command is running in the background...",
            },
          ],
        });
      });

      childProc.stderr?.on("data", (data) => {
        if (isProcessBackgrounded(toolCallId)) return;
        terminalOutput += getDecodedOutput(data);
        if (toolCallId && waitForCompletion) {
          updateProcessOutput(toolCallId, terminalOutput);
        }
        extras.onPartialOutput?.({
          toolCallId,
          contextItems: [
            {
              name: "Terminal",
              description: "SSH command output",
              content: terminalOutput,
            },
          ],
        });
      });

      if (!waitForCompletion) {
        const status = "Command is running in the background...";
        resolve([
          {
            name: "Terminal",
            description: "SSH command output",
            content: terminalOutput,
            status: status,
          },
        ]);
      }

      childProc.on("close", (code) => {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        if (sigkillTimeoutId) {
          clearTimeout(sigkillTimeoutId);
        }
        if (toolCallId) {
          if (isProcessBackgrounded(toolCallId)) {
            removeBackgroundedProcess(toolCallId);
            return;
          }
          removeRunningProcess(toolCallId);
        }

        if (waitForCompletion) {
          const status =
            !code || code === 0
              ? "Command completed"
              : `Command failed with exit code ${code}`;
          resolve([
            {
              name: "Terminal",
              description: "SSH command output",
              content: sanitizeTerminalOutput(terminalOutput),
              status: status,
            },
          ]);
        } else {
          extras.onPartialOutput?.({
            toolCallId,
            contextItems: [
              {
                name: "Terminal",
                description: "SSH command output",
                content: sanitizeTerminalOutput(terminalOutput),
                status:
                  code === 0 || !code
                    ? "\nBackground command completed"
                    : `\nBackground command failed with exit code ${code}`,
              },
            ],
          });
        }
      });

      childProc.on("error", (error) => {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        if (sigkillTimeoutId) {
          clearTimeout(sigkillTimeoutId);
        }
        if (toolCallId) {
          if (isProcessBackgrounded(toolCallId)) {
            removeBackgroundedProcess(toolCallId);
            return;
          }
          removeRunningProcess(toolCallId);
        }
        reject(error);
      });
    });
  }

  // Non-streaming fallback (CLI/headless).
  if (waitForCompletion) {
    try {
      const output = await new Promise<{ stdout: string; stderr: string }>(
        (resolve, reject) => {
          let timeoutId: ReturnType<typeof setTimeout> | undefined;
          let sigkillTimeoutId: ReturnType<typeof setTimeout> | undefined;

          const childProc = childProcess.spawn(getSshBinary(), sshArgs);

          if (toolCallId) {
            markProcessAsRunning(toolCallId, childProc, undefined, "");
          }

          let stdout = "";
          let stderr = "";

          const isRunning = () =>
            childProc.exitCode === null && childProc.signalCode === null;

          timeoutId = setTimeout(() => {
            if (isRunning()) {
              stderr += "\n[Timeout: process killed after 5 minutes]\n";
              childProc.kill("SIGTERM");
              sigkillTimeoutId = setTimeout(() => {
                if (isRunning()) {
                  childProc.kill("SIGKILL");
                }
              }, 5_000);
            }
          }, DEFAULT_TOOL_TIMEOUT_MS);

          childProc.stdout?.on("data", (data) => {
            stdout += getDecodedOutput(data);
          });

          childProc.stderr?.on("data", (data) => {
            stderr += getDecodedOutput(data);
          });

          childProc.on("close", (code) => {
            if (timeoutId) {
              clearTimeout(timeoutId);
            }
            if (sigkillTimeoutId) {
              clearTimeout(sigkillTimeoutId);
            }
            if (toolCallId) {
              removeRunningProcess(toolCallId);
            }
            if (code === 0) {
              resolve({ stdout, stderr });
            } else {
              const error = new ContinueError(
                ContinueErrorReason.CommandExecutionFailed,
                `Command failed with exit code ${code}`,
              );
              (error as any).stderr = stderr;
              reject(error);
            }
          });

          childProc.on("error", (error) => {
            if (timeoutId) {
              clearTimeout(timeoutId);
            }
            if (sigkillTimeoutId) {
              clearTimeout(sigkillTimeoutId);
            }
            if (toolCallId) {
              removeRunningProcess(toolCallId);
            }
            reject(error);
          });
        },
      );

      // ssh reports its own errors on stderr; keep both streams (unlike
      // runTerminalCommandImpl, which returns stdout only).
      const combined = [output.stdout, output.stderr]
        .filter((s) => s.length > 0)
        .join("\n");
      const status = "Command completed";
      return [
        {
          name: "Terminal",
          description: "SSH command output",
          content: sanitizeTerminalOutput(combined),
          status: status,
        },
      ];
    } catch (error: any) {
      const status = `Command failed with: ${error.message || error.toString()}`;
      return [
        {
          name: "Terminal",
          description: "SSH command output",
          content: sanitizeTerminalOutput(error.stderr ?? error.toString()),
          status: status,
        },
      ];
    }
  } else {
    // Non-streaming background: detached, fire-and-forget.
    try {
      const childProc = childProcess.spawn(getSshBinary(), sshArgs, {
        detached: true,
        stdio: "ignore",
      });
      childProc.on("close", () => {
        if (isProcessBackgrounded(toolCallId)) {
          removeBackgroundedProcess(toolCallId);
        }
      });
      childProc.on("error", () => {
        if (isProcessBackgrounded(toolCallId)) {
          removeBackgroundedProcess(toolCallId);
        }
      });
      childProc.unref();
      const status = "Command is running in the background...";
      return [
        {
          name: "Terminal",
          description: "SSH command output",
          content: status,
          status: status,
        },
      ];
    } catch (error: any) {
      const status = `Command failed with: ${error.message || error.toString()}`;
      return [
        {
          name: "Terminal",
          description: "SSH command output",
          content: status,
          status: status,
        },
      ];
    }
  }
};

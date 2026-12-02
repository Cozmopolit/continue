import * as vscode from "vscode";
import { getNonce, getUniqueId } from "./vscode";

const MAX_FILES = 80;

// Diagnostic payloads contain only timing/action types/call stacks. No Redux
// state, prompts, tool arguments or conversation content reaches this sink.
export async function persistRuntimeTrace(report: unknown): Promise<void> {
  const workspace = vscode.workspace.workspaceFolders?.[0];
  if (!workspace) return; // Preserve startup diagnostics in the console.

  const directory = vscode.Uri.joinPath(
    workspace.uri,
    ".continue",
    "error-logs",
  );
  await vscode.workspace.fs.createDirectory(directory);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const machine = getUniqueId().replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `trace-${machine}-${timestamp}-${getNonce()}.json`;
  await vscode.workspace.fs.writeFile(
    vscode.Uri.joinPath(directory, filename),
    Buffer.from(JSON.stringify(report, null, 2) + "\n", "utf8"),
  );

  const entries = await vscode.workspace.fs.readDirectory(directory);
  const stale = entries
    .filter(
      ([name, type]) =>
        name.startsWith(`trace-${machine}-`) &&
        name.endsWith(".json") &&
        type === vscode.FileType.File,
    )
    .map(([name]) => name)
    .sort()
    .reverse()
    .slice(MAX_FILES);
  await Promise.allSettled(
    stale.map((name) =>
      vscode.workspace.fs.delete(vscode.Uri.joinPath(directory, name)),
    ),
  );
}

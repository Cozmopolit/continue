import type { Middleware, UnknownAction } from "@reduxjs/toolkit";

const MAX_ACTIONS = 48;
const BURST_SIZE = 32;

interface DiagnosticAction {
  type: string;
  at: number;
  dispatchers: string[];
}

const recentActions: DiagnosticAction[] = [];

function summarizeDispatcher(stack: string | undefined): string[] {
  if (!stack) return [];
  return stack
    .split("\n")
    .slice(2)
    .map((line) => line.trim())
    .filter((line) => line.includes("/assets/"))
    .slice(0, 5);
}

export function createDispatchForensics(
  post: (event: string, data: unknown) => void,
): Middleware {
  let burstCount = 0;
  let firstBurstAt = 0;
  let previousAt = 0;

  return () => (next) => (action) => {
    const now = Date.now();
    const actionType =
      typeof (action as UnknownAction)?.type === "string"
        ? (action as UnknownAction).type
        : "<non-string-action>";
    // A stack is metadata, never the action or store payload. It lets a
    // source-map identify the component/effect that dispatches too often.
    const dispatchers = summarizeDispatcher(new Error().stack);
    recentActions.push({ type: actionType, at: now, dispatchers });
    if (recentActions.length > MAX_ACTIONS) recentActions.shift();

    if (now - firstBurstAt > 100) {
      firstBurstAt = now;
      burstCount = 0;
    }
    burstCount++;
    if (burstCount >= BURST_SIZE && now - previousAt >= 2_000) {
      previousAt = now;
      post("diagnostics/trace", {
        kind: "redux-burst",
        durationMs: now - firstBurstAt,
        actionCount: burstCount,
        actions: recentActions,
      });
    }

    const result = next(action);
    const durationMs = Date.now() - now;
    if (durationMs >= 20) {
      post("diagnostics/dispatch-return", {
        kind: "slow-redux-return",
        type: actionType,
        durationMs,
        dispatchers,
      });
    }
    return result;
  };
}

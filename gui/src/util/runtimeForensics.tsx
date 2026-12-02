import {
  Component,
  ContextType,
  ErrorInfo,
  Profiler,
  ProfilerOnRenderCallback,
  ReactElement,
  ReactNode,
} from "react";
import { IdeMessengerContext } from "../context/IdeMessenger";

const startedAt = Date.now();

function postDiagnostic(kind: string, fields: Record<string, unknown>): void {
  const report = {
    kind,
    timestamp: new Date().toISOString(),
    afterBootMs: Date.now() - startedAt,
    ...fields,
  };
  console.warn(`[Continue diagnostic ${kind}]`, report);
  const native = (globalThis as any).vscode;
  native?.postMessage?.({
    messageType: "diagnostics/trace",
    messageId: `trace-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    data: report,
  });
}

export function installRuntimeForensics(): void {
  window.addEventListener("error", (event) => {
    postDiagnostic("window-error", {
      message: event.message,
      stack: event.error instanceof Error ? event.error.stack : null,
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    postDiagnostic("unhandled-rejection", {
      message: String(event.reason),
      stack: event.reason instanceof Error ? event.reason.stack : null,
    });
  });
  postDiagnostic("boot", { stage: "before-module-load" });
}

export function traceProfile(name: string, children: ReactNode): ReactElement {
  const onRender: ProfilerOnRenderCallback = (
    _id,
    phase,
    actualDuration,
    baseDuration,
  ) => {
    if (phase === "mount" || actualDuration >= 30) {
      postDiagnostic("react-profile", {
        subtree: name,
        phase,
        actualDurationMs: actualDuration,
        baseDurationMs: baseDuration,
      });
    }
  };
  return (
    <Profiler id={name} onRender={onRender}>
      {children}
    </Profiler>
  );
}

// A stack-preserving rethrow lets the existing router error page retain its
// previous behavior. The class boundary has run first with React's real stack.
export class TraceRenderError extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  static contextType = IdeMessengerContext;
  declare context: ContextType<typeof IdeMessengerContext>;
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    postDiagnostic("react-component-stack", {
      message: error.message,
      stack: error.stack ?? null,
      componentStack: info.componentStack ?? null,
    });
    throw error;
  }

  render(): ReactNode {
    return this.props.children;
  }
}

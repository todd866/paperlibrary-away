/** Read the Away service worker's bounded, sanitized local incident history after a reload. */
export type AwayDiagnostic = {
  id?: number;
  at: string;
  route: "book" | "shelf" | "position" | "shell";
  phase: string;
  kind: "timeout" | "body" | "network";
  status?: number;
};

declare global {
  interface Window {
    __awayOfflineDiagnostics?: () => Promise<AwayDiagnostic[]>;
  }
}

export function readAwayDiagnostics(): Promise<AwayDiagnostic[]> {
  return new Promise((resolve) => {
    const worker = typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker.controller
      : null;
    if (!worker || typeof MessageChannel === "undefined") {
      resolve([]);
      return;
    }
    const channel = new MessageChannel();
    let settled = false;
    const finish = (value: AwayDiagnostic[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.port1.close();
      channel.port2.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish([]), 2000);
    channel.port1.onmessage = (event) => {
      finish(Array.isArray(event.data) ? event.data as AwayDiagnostic[] : []);
    };
    try {
      worker.postMessage({ type: "GET_AWAY_DIAGNOSTICS" }, [channel.port2]);
    } catch {
      finish([]);
    }
  });
}

export function installAwayDiagnosticsSupport(): void {
  if (typeof window !== "undefined") window.__awayOfflineDiagnostics = readAwayDiagnostics;
}

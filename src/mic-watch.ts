import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Spawns bin/mic-busy (built from tools/mic-busy.swift) and reports microphone-in-use changes.
 * Returns a stop function. If the helper is missing, logs a warning and does nothing.
 */
export function startMicWatch(onChange: (busy: boolean) => void, binPath = join(import.meta.dir, "..", "bin", "mic-busy")): () => void {
  if (process.env["WHISTLE_MIC_AUTOMUTE"] === "off") return () => {};
  if (!existsSync(binPath)) {
    console.warn(`[whistle] mic auto-mute disabled: ${binPath} not found (build: swiftc -O tools/mic-busy.swift -o bin/mic-busy)`);
    return () => {};
  }
  let stopped = false;
  let proc: ReturnType<typeof Bun.spawn> | null = null;

  const run = async () => {
    while (!stopped) {
      proc = Bun.spawn([binPath], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line === "1" || line === "0") onChange(line === "1");
        }
      }
      onChange(false);
      if (!stopped) await Bun.sleep(2000);
    }
  };
  void run();

  return () => {
    stopped = true;
    try { proc?.kill(); } catch { /* already exited */ }
  };
}

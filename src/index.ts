import { loadConfig } from "./config.ts";
import { startServer } from "./server.ts";

const config = loadConfig();
const { server, runtimeKind, stop } = startServer(config);

console.log(`whistle listening on http://${server.hostname}:${server.port}`);
console.log(`  runtime       : ${runtimeKind} (configured=${config.runtime})`);
console.log(`  live model    : ${config.liveModel} (thinking=${config.liveThinking})`);
console.log(`  summary model : ${config.summaryModel} (thinking=${config.summaryThinking})`);
console.log(`  tts model     : ${config.ttsModel}`);
console.log(`  history dir   : ${config.historyDir ?? "disabled"}`);
if (!config.geminiApiKey) {
  console.warn("  WARNING: GEMINI_API_KEY is empty — copy .env.example to .env and add your key.");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`\n[whistle] shutting down (${signal})...`);
    stop();
    process.exit(0);
  });
}

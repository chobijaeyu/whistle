import { loadConfig, validateConfig } from "./config.ts";
import { startServer } from "./server.ts";
import { startMicWatch } from "./mic-watch.ts";

const config = loadConfig();

try {
  validateConfig(config);
} catch (err) {
  console.error(`[whistle] configuration error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const { server, app, runtimeKind, stop: stopServer } = startServer(config);
const stopMicWatch = startMicWatch((busy) => app.setMicBusy(busy));
const stop = () => {
  stopMicWatch();
  stopServer();
};

console.log(`whistle voice-brief daemon listening on http://${server.hostname}:${server.port}`);
console.log(`  status page   : http://${server.hostname}:${server.port}/`);
console.log(`  runtime       : ${runtimeKind} (configured=${config.runtime})`);
console.log(`  summary model : ${config.summaryModel} (thinking=between_tools, effort=low)`);
console.log(`  tts model     : ${config.ttsModel} (voice=${config.ttsVoice})`);
console.log(`  brief logs    : ${config.logDir ?? "disabled"}`);
if (!config.anthropicApiKey) {
  console.warn("  WARNING: ANTHROPIC_API_KEY is empty — copy .env.example to .env and set your key.");
}
if (!config.geminiApiKey) {
  console.warn("  WARNING: GEMINI_API_KEY is empty — copy .env.example to .env and set your key.");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`\n[whistle] shutting down (${signal})...`);
    stop();
    process.exit(0);
  });
}

import { stripVTControlCharacters } from "node:util";

export function progressLine(text: string) {
  return stripVTControlCharacters(text).replace(/\s+/g, " ").trim();
}

export function workerProgress(model: string) {
  let pending = "";
  let flushTimer: NodeJS.Timeout | undefined;
  let lastOutput = Date.now();

  function write(text: string) {
    const line = progressLine(text);
    if (!line) return;
    console.log(`[${model}] ${line}`);
    lastOutput = Date.now();
  }

  function flush() {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    write(pending);
    pending = "";
  }

  const heartbeat = setInterval(() => {
    if (Date.now() - lastOutput >= 15_000) write("Still working…");
  }, 15_000).unref();

  return {
    text(delta: string) {
      pending += delta;
      flushTimer ??= setTimeout(flush, 500).unref();
    },
    activity(text: string) {
      flush();
      write(text);
    },
    flush,
    close() {
      clearInterval(heartbeat);
      flush();
    },
  };
}

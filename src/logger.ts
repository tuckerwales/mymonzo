import type { Logger } from "./handlers/types.js";

function line(level: string, msg: string, extra?: Record<string, unknown>) {
  const entry = { time: new Date().toISOString(), level, msg, ...extra };
  (level === "error" ? console.error : console.log)(JSON.stringify(entry));
}

export const consoleLogger: Logger = {
  info: (msg, extra) => line("info", msg, extra),
  warn: (msg, extra) => line("warn", msg, extra),
  error: (msg, extra) => line("error", msg, extra),
};

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

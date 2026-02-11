#!/usr/bin/env node
import { CHAT_USAGE, parseChatArgs } from "./chat_core.js";
import { runChatCLI } from "./chat.js";

const main = async () => {
  const argv = process.argv.slice(2);
  const command = argv[0];

  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(`memu commands:\n  chat\n\n${CHAT_USAGE}\n`);
    return;
  }

  if (command !== "chat") {
    process.stderr.write(`Unknown command: ${command}\n`);
    process.stdout.write(`\n${CHAT_USAGE}\n`);
    process.exitCode = 1;
    return;
  }

  try {
    const args = parseChatArgs(argv.slice(1));
    await runChatCLI(args);
  } catch (error: any) {
    const message = String(error?.message ?? error);
    if (message === "help") {
      process.stdout.write(`${CHAT_USAGE}\n`);
      return;
    }
    process.stderr.write(`Error: ${message}\n\n${CHAT_USAGE}\n`);
    process.exitCode = 1;
  }
};

void main();

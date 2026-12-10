#!/usr/bin/env node
import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";

/**
 * Runs inside a sealed box that has no network at all. It gives the command
 * one way out: a local address that leads, through a socket file handed into
 * the box, to the key keeper outside. Nothing else can be reached, because
 * there is nothing else there.
 *
 *   relay <socket> <port> -- <command> [args...]
 */
const [socket, port, dashes, cmd, ...args] = process.argv.slice(2);
if (socket === undefined || port === undefined || dashes !== "--" || cmd === undefined) {
  process.stderr.write("usage: relay <socket> <port> -- <command> [args...]\n");
  process.exit(64);
}

const server = createServer((inside) => {
  const outside = connect(socket);
  inside.pipe(outside).pipe(inside);
  const drop = (): void => { inside.destroy(); outside.destroy(); };
  inside.on("error", drop);
  outside.on("error", drop);
});
server.on("error", (err) => { process.stderr.write(`relay: ${err.message}\n`); process.exit(70); });
server.listen(Number(port), "127.0.0.1", () => {
  const child = spawn(cmd, args, { stdio: "inherit" });
  child.on("error", (err) => { process.stderr.write(`relay: ${err.message}\n`); process.exit(127); });
  child.on("exit", (code, signal) => process.exit(signal ? 137 : code ?? 1));
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
});

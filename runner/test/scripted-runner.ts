// A whole runner process with the scripted engine, for tests that kill it. Its options come in as JSON.
import { pathToFileURL } from "node:url";
import { Runner } from "../src/runner.ts";
import { scripted } from "./scripted.ts";

const { root, url, remote, env, slots } = JSON.parse(process.argv[2]!);
new Runner({
  root,
  info: { id: "r1", kind: "computer", name: "Test", os: process.platform, arch: process.arch, cpus: 4, memoryMb: 8192, slots },
  engines: { scripted },
  link: { url, token: () => "ticket" },
  remote: () => pathToFileURL(remote).href,
  author: { name: "Remy", email: "remy@example.invalid" },
  env,
});

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const instructions = [
  "Build the left edit\nPlan handoff: set a to one",
  "Build the right edit\nPlan handoff: set b to one",
  "Verify both edits\nPlan handoff: leave the checkout unchanged for its configured test",
];

export const checkFile = "verify-handoff.sh";
export const assertion = [
  'set -eu',
  'revision=$(git rev-parse HEAD)',
  'values=$(cat src/a.txt src/b.txt)',
  'printf "revision=%s\\nvalues=%s\\n" "$revision" "$values"',
  'if [ "$values" != 11 ]; then',
  '  printf "requires both fixes\\n" >&2',
  '  exit 1',
  'fi',
  '',
].join("\n");
export const command = "sh verify-handoff.sh; result=$?; printf 'exit=%s\\n' \"$result\"; exit \"$result\"";

export async function planHandoff({ cwd, prompt, canWrite, edit, run, speak }) {
  const lines = prompt.split("\n");
  const task = instructions.findIndex((words) => lines.includes(words.split("\n")[1]));
  if (task < 0 || !existsSync(join(cwd, checkFile))) return false;
  if (task === 2) {
    await speak("The checkout is ready for its configured test.");
    return true;
  }

  if (!canWrite) throw new Error("The plan builder was not given write access");
  const path = task === 0 ? "src/a.txt" : "src/b.txt";
  if (readFileSync(join(cwd, path), "utf8") !== "0") throw new Error("The builder did not start at the fixture base");
  await edit(path, "1");
  const result = await run("git add -- " + path + " && git commit -qm 'Complete fixture edit'");
  if (result.code !== 0) throw new Error("The fixture edit did not commit: " + result.output);
  await speak("I committed one edit.");
  return true;
}

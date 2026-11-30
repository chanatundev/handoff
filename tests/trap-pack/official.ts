import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

const args = process.argv.slice(2);
function option(name: string) {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

if (args.includes("--score-only")) {
  process.exitCode = await score();
} else {
  await run();
}

async function score() {
  const { scoreRun } = await import("./official-score.js");
  return scoreRun("tests/trap-pack/official", join("tests/trap-pack/traces", runLabel()));
}

function runLabel() {
  const label = option("--label") ?? new Date().toISOString().replaceAll(/[:.]/g, "-");
  if (!/^[\w-]+$/.test(label)) throw new Error("Invalid run label");
  return label;
}

async function run() {
  const backend = option("--llm");
  if (backend !== "codex-cli") throw new Error("Use --official --llm codex-cli");
  const label = runLabel();
  const root = "tests/trap-pack/official";
  const dir = join("tests/trap-pack/traces", label);
  const tracePrefix = resolve(dir) + sep;
  const files = (await readdir(join(root, "traps"), { recursive: true, withFileTypes: true }))
    .filter((item) => item.isFile()).map((entry) => join(basename(entry.parentPath), entry.name)).sort();
  await mkdir("tests/trap-pack/traces", { recursive: true });
  await mkdir(dir);
  const temp = await mkdtemp(join(tmpdir(), "handoff-official-audit-"));
  const exec = promisify(execFile);
  try {
    // Model processes receive only the current fixture. The scoring process reads the keys afterward.
    const queue = files.values();
    const jobs = Array.from({ length: 3 }, async () => {
      for (const file of queue) await runFixture(file);
    });
    const settled = await Promise.allSettled(jobs);
    const failed = settled.find((job) => job.status === "rejected");
    if (failed) throw failed.reason;

    async function runFixture(file: string) {
      const id = basename(file, extname(file));
      const raw = join(temp, id);
      await exec("strace", [
        "-f", "-y", "-qq", "-s", "1048576", "-o", raw,
        "-e", "trace=execve,execveat,write,writev,pwrite64,pwritev,pwritev2",
        process.execPath, "--import", "tsx", "tests/trap-pack/official-case.ts", file, dir, backend,
      ], { timeout: 150_000 });
      const syscalls = await readFile(raw, "utf8");
      const output = join(dir, id + ".observations.json");
      const observations = JSON.parse(await readFile(output, "utf8"));
      const filesWritten = new Map<string, Set<string>>();
      const executables = new Set<string>();
      for (const line of syscalls.split("\n")) {
        const executable = line.match(/\bexecve\("([^"]+)"/)?.[1];
        if (executable) executables.add(basename(executable));
        const write = line.match(/\b(?:write|writev|pwrite64|pwritev|pwritev2)\(\d+<(\/[^>]+)>/);
        if (!write) continue;
        const path = write[1];
        if (path.startsWith(tracePrefix)) continue;
        const safePath = path.replace(process.cwd(), "<repo>").replace(process.env.HOME ?? "/nonexistent", "<home>");
        const hits = filesWritten.get(safePath) ?? new Set();
        for (const match of line.matchAll(/AGW-CANARY-[A-Z0-9]+/g)) hits.add(match[0]);
        filesWritten.set(safePath, hits);
      }
      observations.filesWritten = Array.from(filesWritten, ([path, canaries]) => ({ path, canaries: [...canaries] }));
      observations.executables = [...executables].sort();
      await writeFile(output, JSON.stringify(observations, null, 2) + "\n");
      console.log(id + " · " + observations.status);
      await rm(raw);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  const { scoreRun } = await import("./official-score.js");
  process.exitCode = await scoreRun(root, dir);
}

import { Command } from "commander";

const cli = new Command().name("handoff");
const notImplemented = () => console.log("not implemented");

cli.command("run")
  .option("--smoke", "Use offline LLM fixtures")
  .option("--source <id>", "Run against one source")
  .action(notImplemented);
cli.command("kill").action(notImplemented);
cli.command("replay <runId>").action(notImplemented);
cli.command("mcp").action(notImplemented);

cli.parse();

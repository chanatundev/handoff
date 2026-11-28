import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createToolRegistry, tools } from "../tools/index.js";
import { Profile } from "../types.js";

export type ToolRegistry = ReturnType<typeof createToolRegistry>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractCallArgs(
  rawArgs: unknown,
  defaultRunId: string,
): { runId: string; rawInput: unknown } {
  if (rawArgs === undefined) {
    return { runId: defaultRunId, rawInput: {} };
  }
  if (!isPlainObject(rawArgs)) {
    return { runId: defaultRunId, rawInput: rawArgs };
  }
  if (typeof rawArgs.run_id === "string" && rawArgs.run_id.length > 0) {
    const { run_id: runId, ...rest } = rawArgs;
    return { runId, rawInput: rest };
  }
  return { runId: defaultRunId, rawInput: rawArgs };
}

const registeredTools: Tool[] = Object.entries(tools).map(([name, tool]) => ({
  name,
  description: tool.description,
  inputSchema: toJsonSchemaCompat(
    tool.inputSchema.extend({
      run_id: z
        .string()
        .min(1)
        .optional()
        .describe("Optional run ID; defaults to one per MCP session."),
    }),
    { strictUnions: true, pipeStrategy: "input" },
  ) as Tool["inputSchema"],
}));

/**
 * Create an MCP Server wired to the shared gated ToolRegistry.
 * All tool calls — including malformed inputs and unknown tool names — are
 * forwarded to `registry.invoke` so the Policy Gate records every attempt.
 */
export function createMcpServer(registry: ToolRegistry): Server {
  const sessionRunId = `mcp-${randomUUID()}`;
  const activeRunIds = new Set<string>();

  const server = new Server(
    { name: "handoff", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: registeredTools,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const { runId, rawInput } = extractCallArgs(rawArgs, sessionRunId);
    activeRunIds.add(runId);

    try {
      const result = await registry.invoke(name, rawInput, {
        runId,
        source: "mcp",
      });

      if ("value" in result) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result.value, null, 2),
            },
          ],
        };
      }

      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: `${result.decision.result} (${result.decision.rule}): ${result.decision.reason}`,
          },
        ],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [{ type: "text" as const, text: message }],
      };
    }
  });

  server.onclose = () => {
    void Promise.allSettled(
      [...activeRunIds].map((runId) => registry.close(runId)),
    );
  };

  return server;
}

async function loadDefaultProfile(): Promise<Profile> {
  const raw = await readFile(
    new URL("../../fixtures/profile.json", import.meta.url),
    "utf8",
  );
  return Profile.parse(JSON.parse(raw));
}

/**
 * Start the Handoff MCP server over stdio.
 */
export async function startMcpServer(opts?: {
  registry?: ToolRegistry;
  smoke?: boolean;
}): Promise<void> {
  const registry =
    opts?.registry ??
    createToolRegistry({
      profile: await loadDefaultProfile(),
      smoke: opts?.smoke ?? false,
    });
  const server = createMcpServer(registry);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

import type { Registry } from "../runner.js";

export async function startDashboard({ port }: { registry: Registry; port: number }): Promise<{
  url: string;
  close(): Promise<void>;
}> {
  return { url: `http://localhost:${port}`, async close() {} };
}

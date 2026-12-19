import { config as loadDotenv } from "dotenv";

loadDotenv({ quiet: true });

export const config = {
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || undefined,
  model: process.env.HANDOFF_MODEL || "claude-sonnet-5-5",
  portal1Url: process.env.PORTAL1_URL || "http://localhost:4001",
  portal2Url: process.env.PORTAL2_URL || "http://localhost:4002",
  stepCap: 25,
  spendCapUsd: 0.50,
};

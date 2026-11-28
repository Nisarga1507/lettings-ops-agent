import Fastify from "fastify";
import { Pool } from "pg";
import { registerWorkflowRoutes } from "./routes/workflow.js";
import { createDeterministicWorkflowExecutor } from "./router/deterministicRouter.js";

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/lettings_ops";
const RISK_GATE_URL = process.env.RISK_GATE_URL ?? "http://127.0.0.1:8000";

export async function buildServer() {
  const app = Fastify({ logger: true });
  const pgPool = new Pool({ connectionString: DATABASE_URL });

  const executeWorkflow = createDeterministicWorkflowExecutor({
    riskGateUrl: RISK_GATE_URL,
  });

  app.get("/health", async () => ({
    status: "ok",
    service: "lettings-ops-orchestrator",
  }));

  await registerWorkflowRoutes(app, {
    pgPool,
    executeWorkflow,
  });

  app.addHook("onClose", async () => {
    await pgPool.end();
  });

  return app;
}

const isMainModule =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith("server.ts");

if (isMainModule) {
  buildServer()
    .then((app) => app.listen({ port: PORT, host: HOST }))
    .catch((err) => {
      console.error("Failed to start lettings-ops-agent server:", err);
      process.exit(1);
    });
}

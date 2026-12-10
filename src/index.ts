import { Hono } from "hono";
import { handleDecide } from "./session-manager.js";

const app = new Hono();

app.get("/health", (c) => {
  return c.json({ status: "ok" }, 200);
});

app.post("/decide", async (c) => {
  const rawText = await c.req.text();
  const result = await handleDecide(rawText);
  return c.json(result.body, result.status);
});

export default app;

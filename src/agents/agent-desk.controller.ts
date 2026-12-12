import { Router } from "express";
import { producerIdOf } from "../core/http/authenticate.js";
import type { AgentDeskService } from "./agent-desk.service.js";

/** AG3: `GET /agents/desk`, the owner's view of the agents at work. No input to validate: the owner comes from the token. */
export function agentDeskRouter(desk: AgentDeskService): Router {
  const r = Router();
  r.get("/desk", async (req, res) => {
    res.json(await desk.view(producerIdOf(req)));
  });
  return r;
}

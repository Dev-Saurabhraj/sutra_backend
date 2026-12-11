import type { Logger } from "../core/logger.js";
import type { BriefService } from "../modules/brief/brief.service.js";

const EVERY_MS = 10 * 60_000;

/**
 * Checks every 10 minutes whether today's 8 AM summary has gone out. The service itself skips businesses that
 * already have today's alert, so restarts and several API instances never send it twice.
 * Started by server.ts only (not by tests or scripts).
 */
export function startMorningBriefJob(brief: BriefService, logger: Logger): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const sent = await brief.deliverAll(logger);
      if (sent > 0) logger.info({ sent }, "morning summaries raised");
    } catch (err) {
      logger.warn({ err }, "morning summary job failed; will retry");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), EVERY_MS);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}

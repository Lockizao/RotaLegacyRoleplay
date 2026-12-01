import { handlePontoCron } from "../../_shared/discord-cron.js";

export function onRequest(context) {
  return handlePontoCron(context.request, context.env || {});
}

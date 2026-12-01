import { handleAoVivo } from "../_shared/ao-vivo.js";

export function onRequest(context) {
  return handleAoVivo(context.request, context.env || {}, context);
}

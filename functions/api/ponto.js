import { handlePonto } from "../_shared/ponto.js";

export function onRequest(context) {
  return handlePonto(context.request, context.env || {});
}

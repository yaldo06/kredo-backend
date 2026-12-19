import { CORS_HEADERS, json, badRequest } from "./utils.js";
import { handleApiRoute } from "./api.js";
import { handleTelegramWebhook } from "./telegram.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      if (url.pathname === "/webhook/telegram" && request.method === "POST") {
        return await handleTelegramWebhook(request, env);
      }

      if (url.pathname.startsWith("/api/")) {
        return await handleApiRoute(request, env, url);
      }

      return json({
        ok: true,
        service: "Kredo. Backend API",
        endpoints: [
          "/api/health",
          "/api/classes",
          "/api/feed",
          "/api/tasks",
          "/api/kredopay/deposit",
          "/api/kredopay/withdraw",
          "/api/ai",
          "/webhook/telegram",
        ],
      });
    } catch (err) {
      return badRequest(err?.message || "Erreur interne du serveur.", 500);
    }
  },
};

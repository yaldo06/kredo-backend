import { handleApi } from './api.js';
import { handleAi } from './ai.js';
import { handleTelegram } from './telegram.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    try {
      // Santé du Worker
      if (path === '/' || path === '/api/health') {
        return json({ ok: true, service: 'Kredo. Backend', status: 'online' });
      }

      // Webhook Telegram (centre de contrôle admin)
      if (path === '/webhook/telegram' && request.method === 'POST') {
        const update = await request.json();
        ctx.waitUntil(handleTelegram(update, env));
        return json({ ok: true });
      }

      // Proxy Kredo IA (Cloudflare Workers AI)
      if (path === '/api/ai' && request.method === 'POST') {
        return await handleAi(request, env);
      }

      // Routes API principales de l'application web
      if (path.startsWith('/api/')) {
        return await handleApi(request, env, url);
      }

      return json({ ok: false, error: 'Route introuvable' }, 404);
    } catch (err) {
      return json({ ok: false, error: err.message || 'Erreur interne' }, 500);
    }
  },
};

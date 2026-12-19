export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

export function badRequest(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

export function formatFcfa(amount) {
  const n = Math.round(Number(amount) || 0);
  return `${n.toLocaleString("fr-FR")} FCFA`;
}

export function makeToken(length = 40) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function makeMemberCode() {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  const num = 1000 + (((bytes[0] << 8) | bytes[1]) % 9000);
  return `KRD-${num}`;
}

export function makeRef(prefix = "KP") {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `${prefix}-${hex}`;
}

export async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function getSetting(env, key, fallback = "") {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : fallback;
}

export async function setSetting(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
  )
    .bind(key, String(value))
    .run();
}

export async function getAllSettings(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
  const map = {};
  for (const r of results || []) map[r.key] = r.value;
  return map;
}

export async function logAdmin(env, adminId, action, target = "", details = "") {
  try {
    await env.DB.prepare(
      "INSERT INTO admin_logs (admin_id, action, target, details) VALUES (?, ?, ?, ?)"
    )
      .bind(String(adminId), action, String(target || ""), String(details || "").slice(0, 500))
      .run();
  } catch {
    // ne bloque jamais l'action principale
  }
}

export async function getAuthUser(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return null;

  const row = await env.DB.prepare(
    `SELECT u.id, u.member_code, u.telegram_id, u.name, u.phone, u.class_level,
            u.balance_fcfa, u.daily_completed, u.streak_days, u.status, u.charte_accepted,
            c.code AS class_code, c.name AS class_name, c.maintain_quota, c.min_withdraw_fcfa
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN classes c ON c.level = u.class_level
     WHERE s.token = ? AND datetime(s.expires_at) > datetime('now')`
  )
    .bind(token)
    .first();

  if (!row || row.status === "banned") return null;
  return { user: row, token };
}

export function sanitizeUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  if (raw.startsWith("https://") || raw.startsWith("http://")) return raw;
  return "";
}

```javascript
import {
  json,
  badRequest,
  makeToken,
  makeMemberCode,
  makeRef,
  sha256,
  getAllSettings,
  getSetting,
  getAuthUser,
  sanitizeUrl,
} from "./utils.js";
import { handleAiRequest } from "./ai.js";

async function notifyAdmin(env, text, replyMarkup = null) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.ADMIN_CHAT_ID) return;
  try {
    const body = {
      chat_id: String(env.ADMIN_CHAT_ID).trim(),
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    };
    if (replyMarkup) body.reply_markup = replyMarkup;
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {}
}

function escHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function handleApiRoute(request, env, url) {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  // Santé & infos publiques
  if (method === "GET" && path === "/api/health") {
    return json({
      ok: true,
      service: "Kredo. Backend",
      hasDb: Boolean(env.DB),
      hasAi: Boolean(env.AI),
      hasTelegram: Boolean(env.TELEGRAM_BOT_TOKEN && env.ADMIN_CHAT_ID),
      time: new Date().toISOString(),
    });
  }

  if (method === "GET" && path === "/api/classes") {
    const { results } = await env.DB.prepare("SELECT * FROM classes ORDER BY level ASC").all();
    return json({ ok: true, classes: results || [] });
  }

  if (method === "GET" && path === "/api/settings/public") {
    const s = await getAllSettings(env);
    return json({
      ok: true,
      withdrawFeePct: Number(s.withdraw_fee_pct || 5),
      antiFraudSeconds: Number(s.anti_fraud_seconds || 12),
      orangeNumber: s.orange_number || "+226 07 00 00 00",
      waveNumber: s.wave_number || "+226 05 00 00 00",
      maintenanceMode: s.maintenance_mode === "1",
    });
  }

  // Maintenance gate (sauf health/auth/ai)
  const maintenance = (await getSetting(env, "maintenance_mode", "0")) === "1";
  if (maintenance && !path.startsWith("/api/auth/") && path !== "/api/health") {
    return badRequest("Kredo. est temporairement en maintenance. Réessayez bientôt.", 503);
  }

  // AUTH
  if (method === "POST" && path === "/api/auth/register") {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return badRequest("JSON invalide.");
    }
    const name = String(body.name || "").trim().slice(0, 60);
    const phone = String(body.phone || "").trim().slice(0, 30);
    const password = String(body.password || "");
    const referredBy = String(body.referredBy || "").trim().slice(0, 20) || null;

    if (!name || !phone || password.length < 4) {
      return badRequest("Nom, téléphone et mot de passe (4 caractères min.) requis.");
    }

    const exists = await env.DB.prepare("SELECT id FROM users WHERE phone = ?").bind(phone).first();
    if (exists) return badRequest("Ce numéro est déjà inscrit.", 409);

    const passwordHash = await sha256(`kredo_salt_v1:${password}`);
    const memberCode = makeMemberCode();

    const insert = await env.DB.prepare(
      `INSERT INTO users (member_code, name, phone, password_hash, class_level, referred_by, charte_accepted)
       VALUES (?, ?, ?, ?, 1, ?, ?)`
    )
      .bind(memberCode, name, phone, passwordHash, referredBy, body.charteAccepted ? 1 : 0)
      .run();

    const userId = insert.meta.last_row_id;
    const token = makeToken();
    await env.DB.prepare(
      "INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+30 days'))"
    )
      .bind(token, userId)
      .run();

    await notifyAdmin(
      env,
      `<b>👤 Nouveau membre inscrit</b>\n` +
        `Nom : <b>${escHtml(name)}</b>\n` +
        `Code : <code>${escHtml(memberCode)}</code>\n` +
        `Tél : <code>${escHtml(phone)}</code>` +
        (referredBy ? `\nParrain : <code>${escHtml(referredBy)}</code>` : "")
    );

    return json({ ok: true, token, memberCode });
  }

  if (method === "POST" && path === "/api/auth/login") {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return badRequest("JSON invalide.");
    }
    const phone = String(body.phone || "").trim();
    const password = String(body.password || "");
    if (!phone || !password) return badRequest("Téléphone et mot de passe requis.");

    const passwordHash = await sha256(`kredo_salt_v1:${password}`);
    const user = await env.DB.prepare(
      "SELECT id, member_code, status FROM users WHERE phone = ? AND password_hash = ?"
    )
      .bind(phone, passwordHash)
      .first();

    if (!user) return badRequest("Identifiants incorrects.", 401);
    if (user.status === "banned") return badRequest("Ce compte est suspendu.", 403);

    const token = makeToken();
    await env.DB.prepare(
      "INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+30 days'))"
    )
      .bind(token, user.id)
      .run();

    return json({ ok: true, token, memberCode: user.member_code });
  }

  const auth = await getAuthUser(request, env);

  // Kredo IA (accessible aux membres connectés ou en mode invité léger)
  if (method === "POST" && path === "/api/ai") {
    return handleAiRequest(request, env, auth?.user || null);
  }

  // FEED (public ou enrichi avec les interactions de l'utilisateur)
  if (method === "GET" && path === "/api/feed") {
    const cat = url.searchParams.get("cat") || "all";
    const userId = auth?.user?.id || null;

    let rows;
    if (userId) {
      const sql =
        cat && cat !== "all" && cat !== "saved"
          ? `SELECT p.*, COALESCE(pi.liked, 0) AS liked, COALESCE(pi.saved, 0) AS saved, COALESCE(pi.dismissed, 0) AS dismissed
             FROM posts p
             LEFT JOIN post_interactions pi ON pi.post_id = p.id AND pi.user_id = ?
             WHERE p.status = 'active' AND p.cat = ? AND COALESCE(pi.dismissed, 0) = 0
             ORDER BY p.created_at DESC`
          : `SELECT p.*, COALESCE(pi.liked, 0) AS liked, COALESCE(pi.saved, 0) AS saved, COALESCE(pi.dismissed, 0) AS dismissed
             FROM posts p
             LEFT JOIN post_interactions pi ON pi.post_id = p.id AND pi.user_id = ?
             WHERE p.status = 'active' AND COALESCE(pi.dismissed, 0) = 0
               ${cat === "saved" ? "AND COALESCE(pi.saved, 0) = 1" : ""}
             ORDER BY p.created_at DESC`;
      const res =
        cat && cat !== "all" && cat !== "saved"
          ? await env.DB.prepare(sql).bind(userId, cat).all()
          : await env.DB.prepare(sql).bind(userId).all();
      rows = res.results || [];
    } else {
      const sql =
        cat && cat !== "all" && cat !== "saved"
          ? "SELECT *, 0 AS liked, 0 AS saved, 0 AS dismissed FROM posts WHERE status = 'active' AND cat = ? ORDER BY created_at DESC"
          : "SELECT *, 0 AS liked, 0 AS saved, 0 AS dismissed FROM posts WHERE status = 'active' ORDER BY created_at DESC";
      const res =
        cat && cat !== "all" && cat !== "saved"
          ? await env.DB.prepare(sql).bind(cat).all()
          : await env.DB.prepare(sql).all();
      rows = res.results || [];
    }

    return json({ ok: true, posts: rows });
  }

  // Routes authentifiées
  if (!auth) {
    return badRequest("Authentification requise.", 401);
  }
  const user = auth.user;

  if (method === "GET" && path === "/api/me") {
    return json({ ok: true, user });
  }

  if (method === "POST" && path === "/api/auth/logout") {
    await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(auth.token).run();
    return json({ ok: true });
  }

  // Interactions post (like / save / dismiss)
  const interactMatch = path.match(/^\/api\/posts\/(\d+)\/interact$/);
  if (method === "POST" && interactMatch) {
    const postId = Number(interactMatch[1]);
    let body = {};
    try {
      body = await request.json();
    } catch {
      return badRequest("JSON invalide.");
    }
    const action = String(body.action || "");
    if (!["like", "save", "dismiss"].includes(action)) {
      return badRequest("Action invalide (like, save, dismiss).");
    }

    const post = await env.DB.prepare("SELECT id FROM posts WHERE id = ?").bind(postId).first();
    if (!post) return badRequest("Publication introuvable.", 404);

    const existing = await env.DB.prepare(
      "SELECT liked, saved, dismissed FROM post_interactions WHERE user_id = ? AND post_id = ?"
    )
      .bind(user.id, postId)
      .first();

    let liked = existing ? existing.liked : 0;
    let saved = existing ? existing.saved : 0;
    let dismissed = existing ? existing.dismissed : 0;

    if (action === "like") {
      liked = liked ? 0 : 1;
      await env.DB.prepare(
        "UPDATE posts SET likes_count = MAX(0, likes_count + ?) WHERE id = ?"
      )
        .bind(liked ? 1 : -1, postId)
        .run();
    } else if (action === "save") {
      saved = saved ? 0 : 1;
    } else if (action === "dismiss") {
      dismissed = 1;
    }

    await env.DB.prepare(
      `INSERT INTO post_interactions (user_id, post_id, liked, saved, dismissed, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_id, post_id) DO UPDATE SET
         liked = excluded.liked, saved = excluded.saved, dismissed = excluded.dismissed, updated_at = datetime('now')`
    )
      .bind(user.id, postId, liked, saved, dismissed)
      .run();

    return json({ ok: true, liked: Boolean(liked), saved: Boolean(saved), dismissed: Boolean(dismissed) });
  }

  // Accepter une tâche
  const acceptMatch = path.match(/^\/api\/posts\/(\d+)\/accept$/);
  if (method === "POST" && acceptMatch) {
    const postId = Number(acceptMatch[1]);
    const post = await env.DB.prepare(
      "SELECT * FROM posts WHERE id = ? AND status = 'active'"
    )
      .bind(postId)
      .first();

    if (!post) return badRequest("Publication introuvable ou inactive.", 404);
    if (post.spots_left <= 0) return badRequest("Plus aucune place disponible.", 409);
    if (user.class_level < post.min_class) {
      return badRequest(`Classe ${String(post.min_class).padStart(2, "0")} requise.`, 403);
    }

    const dup = await env.DB.prepare(
      "SELECT id FROM task_submissions WHERE user_id = ? AND post_id = ? AND status IN ('progress', 'review', 'approved')"
    )
      .bind(user.id, postId)
      .first();
    if (dup) return badRequest("Vous avez déjà réservé cette mission.", 409);

    const ins = await env.DB.prepare(
      `INSERT INTO task_submissions (user_id, post_id, title, reward_fcfa, link, proof_label, status)
       VALUES (?, ?, ?, ?, ?, ?, 'progress')`
    )
      .bind(user.id, post.id, post.title, post.reward_fcfa, sanitizeUrl(post.link), post.proof_label)
      .run();

    await env.DB.prepare("UPDATE posts SET spots_left = MAX(0, spots_left - 1) WHERE id = ?")
      .bind(post.id)
      .run();

    return json({ ok: true, taskId: ins.meta.last_row_id });
  }

  // Liste des tâches du membre
  if (method === "GET" && path === "/api/tasks") {
    const { results } = await env.DB.prepare(
      "SELECT * FROM task_submissions WHERE user_id = ? ORDER BY id DESC LIMIT 100"
    )
      .bind(user.id)
      .all();
    return json({ ok: true, tasks: results || [] });
  }

  // Soumettre une preuve (contrôle anti-fraude côté serveur)
  const submitMatch = path.match(/^\/api\/tasks\/(\d+)\/submit$/);
  if (method === "POST" && submitMatch) {
    const taskId = Number(submitMatch[1]);
    let body = {};
    try {
      body = await request.json();
    } catch {
      return badRequest("JSON invalide.");
    }
    const proofText = String(body.proofText || "").trim().slice(0, 300);
    if (proofText.length < 2) return badRequest("Veuillez saisir votre preuve texte.");

    const task = await env.DB.prepare(
      "SELECT * FROM task_submissions WHERE id = ? AND user_id = ? AND status = 'progress'"
    )
      .bind(taskId, user.id)
      .first();
    if (!task) return badRequest("Tâche introuvable ou déjà soumise.", 404);

    const requiredSec = Number(await getSetting(env, "anti_fraud_seconds", "12"));
    const startedMs = Date.parse(task.started_at + "Z");
    const elapsedSec = Number.isFinite(startedMs) ? (Date.now() - startedMs) / 1000 : requiredSec;
    if (elapsedSec < requiredSec) {
      const wait = Math.ceil(requiredSec - elapsedSec);
      return badRequest(`Contrôle anti-fraude : patientez encore ${wait} s.`, 429);
    }

    await env.DB.prepare(
      `UPDATE task_submissions
       SET proof_text = ?, status = 'review', submitted_at = datetime('now')
       WHERE id = ? AND user_id = ?`
    )
      .bind(proofText, taskId, user.id)
      .run();

    if (env.TELEGRAM_BOT_TOKEN && env.ADMIN_CHAT_ID) {
      const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const msgText =
        `<b>🔔 Nouvelle preuve à vérifier</b>\n` +
        `ID : <code>#${taskId}</code>\n` +
        `Membre : <b>${esc(user.name)}</b> (<code>${esc(user.member_code)}</code>)\n` +
        `Mission : ${esc(task.title)}\n` +
        `Gain : <b>${Number(task.reward_fcfa || 0).toLocaleString("fr-FR")} FCFA</b>\n\n` +
        `Preuve : <code>${esc(proofText)}</code>`;
      try {
        await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: String(env.ADMIN_CHAT_ID).trim(),
            text: msgText,
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "✅ Approuver", callback_data: `task:approve:${taskId}` },
                  { text: "❌ Refuser", callback_data: `task:reject:${taskId}` },
                ],
              ],
            },
          }),
        });
      } catch {}
    }

    return json({ ok: true, status: "review" });
  }

  // Grand livre
  if (method === "GET" && path === "/api/ledger") {
    const { results } = await env.DB.prepare(
      "SELECT * FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 100"
    )
      .bind(user.id)
      .all();
    return json({ ok: true, ledger: results || [] });
  }

  // Kredo Pay : Dépôt (passage de classe 02+)
  if (method === "POST" && path === "/api/kredopay/deposit") {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return badRequest("JSON invalide.");
    }
    const methodPay = String(body.method || "orange");
    const phone = String(body.phone || "").trim().slice(0, 30);
    const targetClass = Number(body.targetClass || 0);

    if (!["orange", "wave"].includes(methodPay)) return badRequest("Méthode invalide (orange ou wave).");
    if (!phone) return badRequest("Numéro de téléphone requis.");
    if (targetClass < 2 || targetClass > 10) {
      return badRequest("Les dépôts débutent à la Classe 02 Aspirant.");
    }

    const cls = await env.DB.prepare("SELECT * FROM classes WHERE level = ?").bind(targetClass).first();
    if (!cls) return badRequest("Classe invalide.");

    const ref = makeRef("DEP");
    const payNumber = await getSetting(
      env,
      methodPay === "wave" ? "wave_number" : "orange_number",
      methodPay === "wave" ? "+226 05 00 00 00" : "+226 07 00 00 00"
    );

    const depInsert = await env.DB.prepare(
      `INSERT INTO transactions (ref, user_id, type, method, phone, amount_fcfa, fee_fcfa, net_amount_fcfa, target_class, status, session_expires_at)
       VALUES (?, ?, 'deposit', ?, ?, ?, 0, ?, ?, 'pending', datetime('now', '+10 minutes'))`
    )
      .bind(ref, user.id, methodPay, phone, cls.price_fcfa, cls.price_fcfa, cls.level)
      .run();
    const depId = depInsert.meta.last_row_id;

    await notifyAdmin(
      env,
      `<b>⬆️ Nouveau dépôt Kredo Pay</b>\n` +
        `Réf : <code>${escHtml(ref)}</code>\n` +
        `Membre : <b>${escHtml(user.name)}</b> (<code>${escHtml(user.member_code)}</code>)\n` +
        `Méthode : <b>${methodPay.toUpperCase()}</b> · Tél : <code>${escHtml(phone)}</code>\n` +
        `Classe visée : <b>${String(cls.level).padStart(2, "0")}</b> · Montant : <b>${Number(cls.price_fcfa || 0).toLocaleString("fr-FR")} FCFA</b>`,
      {
        inline_keyboard: [[
          { text: "✅ Valider classe", callback_data: `dep:approve:${depId}` },
          { text: "❌ Refuser", callback_data: `dep:reject:${depId}` },
        ]],
      }
    );

    return json({
      ok: true,
      ref,
      method: methodPay,
      payNumber,
      amountFcfa: cls.price_fcfa,
      targetClass: cls.level,
      expiresInSeconds: 600,
    });
  }

  // Kredo Pay : Retrait
  if (method === "POST" && path === "/api/kredopay/withdraw") {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return badRequest("JSON invalide.");
    }
    const methodPay = String(body.method || "orange");
    const phone = String(body.phone || "").trim().slice(0, 30);
    const amountFcfa = Math.floor(Number(body.amountFcfa || 0));

    if (!["orange", "wave"].includes(methodPay)) return badRequest("Méthode invalide (orange ou wave).");
    if (!phone) return badRequest("Numéro de réception requis.");
    if (amountFcfa < user.min_withdraw_fcfa) {
      return badRequest(`Retrait minimal pour votre classe : ${user.min_withdraw_fcfa.toLocaleString("fr-FR")} FCFA.`);
    }
    if (amountFcfa > user.balance_fcfa) {
      return badRequest("Solde insuffisant.");
    }

    const feePct = Number(await getSetting(env, "withdraw_fee_pct", "5"));
    const feeFcfa = Math.round((amountFcfa * feePct) / 100);
    const netFcfa = Math.max(0, amountFcfa - feeFcfa);
    const ref = makeRef("RET");

    const updateBal = await env.DB.prepare(
      "UPDATE users SET balance_fcfa = balance_fcfa - ?, updated_at = datetime('now') WHERE id = ? AND balance_fcfa >= ?"
    )
      .bind(amountFcfa, user.id, amountFcfa)
      .run();

    if (!updateBal.meta.changes) {
      return badRequest("Solde insuffisant.");
    }

    const wdInsert = await env.DB.prepare(
      `INSERT INTO transactions (ref, user_id, type, method, phone, amount_fcfa, fee_fcfa, net_amount_fcfa, status)
       VALUES (?, ?, 'withdraw', ?, ?, ?, ?, ?, 'pending')`
    )
      .bind(ref, user.id, methodPay, phone, amountFcfa, feeFcfa, netFcfa)
      .run();
    const wdId = wdInsert.meta.last_row_id;

    await notifyAdmin(
      env,
      `<b>💸 Nouvelle demande de retrait</b>\n` +
        `Réf : <code>${escHtml(ref)}</code>\n` +
        `Membre : <b>${escHtml(user.name)}</b> (<code>${escHtml(user.member_code)}</code>)\n` +
        `Méthode : <b>${methodPay.toUpperCase()}</b> · Tél : <code>${escHtml(phone)}</code>\n` +
        `Brut : ${Number(amountFcfa).toLocaleString("fr-FR")} FCFA · Net : <b>${Number(netFcfa).toLocaleString("fr-FR")} FCFA</b>`,
      {
        inline_keyboard: [[
          { text: "✅ Marquer payé", callback_data: `wd:approve:${wdId}` },
          { text: "❌ Refuser & rembourser", callback_data: `wd:reject:${wdId}` },
        ]],
      }
    );

    await env.DB.prepare(
      "INSERT INTO ledger (user_id, label, amount_fcfa, ref) VALUES (?, ?, ?, ?)"
    )
      .bind(user.id, `Demande de retrait (${methodPay.toUpperCase()})`, -amountFcfa, ref)
      .run();

    return json({
      ok: true,
      ref,
      amountFcfa,
      feeFcfa,
      netFcfa,
      status: "pending",
    });
  }

  return badRequest("Route API introuvable.", 404);
}
```

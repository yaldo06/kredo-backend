import {
  formatFcfa,
  getAllSettings,
  setSetting,
  logAdmin,
  sanitizeUrl,
} from "./utils.js";

const CAT_TAGS = {
  canal: "Canal",
  video: "Vidéo",
  web: "Article",
  vip: "VIP",
};

async function tgCall(env, method, payload) {
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json().catch(() => ({ ok: false }));
}

async function sendMsg(env, chatId, text, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgCall(env, "sendMessage", payload);
}

async function editOrSend(env, chatId, messageId, text, replyMarkup = null) {
  if (!messageId) return sendMsg(env, chatId, text, replyMarkup);
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const r = await tgCall(env, "editMessageText", payload);
  if (!r?.ok) return sendMsg(env, chatId, text, replyMarkup);
  return r;
}

function escapeTg(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function mainMenuMarkup() {
  return {
    inline_keyboard: [
      [
        { text: "📊 Stats", callback_data: "menu:stats" },
        { text: "📝 Nouvelle annonce", callback_data: "menu:newpost" },
      ],
      [
        { text: "🗂 Publications", callback_data: "menu:posts" },
        { text: "✅ Preuves en attente", callback_data: "menu:pending" },
      ],
      [
        { text: "💸 Retraits", callback_data: "menu:withdraws" },
        { text: "⬆️ Dépôts", callback_data: "menu:deposits" },
      ],
      [
        { text: "👥 Membres", callback_data: "menu:users:0" },
        { text: "⚙️ Config", callback_data: "menu:config" },
      ],
      [
        { text: "📜 Logs", callback_data: "menu:logs" },
      ],
    ],
  };
}

async function getBotState(env, chatId) {
  const row = await env.DB.prepare("SELECT * FROM bot_state WHERE chat_id = ?")
    .bind(String(chatId))
    .first();
  if (!row || !row.flow) return null;
  let payload = {};
  try {
    payload = JSON.parse(row.payload_json || "{}");
  } catch {
    payload = {};
  }
  return { flow: row.flow, step: row.step, payload };
}

async function setBotState(env, chatId, flow, step, payload = {}) {
  await env.DB.prepare(
    `INSERT INTO bot_state (chat_id, flow, step, payload_json, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(chat_id) DO UPDATE SET
       flow = excluded.flow, step = excluded.step, payload_json = excluded.payload_json, updated_at = datetime('now')`
  )
    .bind(String(chatId), flow, step, JSON.stringify(payload))
    .run();
}

async function clearBotState(env, chatId) {
  await env.DB.prepare("DELETE FROM bot_state WHERE chat_id = ?").bind(String(chatId)).run();
}

async function findUser(env, identifier) {
  const q = String(identifier || "").trim();
  if (!q) return null;
  if (/^\d+$/.test(q)) {
    return env.DB.prepare("SELECT * FROM users WHERE id = ? OR telegram_id = ? OR phone = ?")
      .bind(Number(q), q, q)
      .first();
  }
  return env.DB.prepare("SELECT * FROM users WHERE UPPER(member_code) = UPPER(?) OR phone = ?")
    .bind(q, q)
    .first();
}

async function showStats(env, chatId, messageId = null) {
  const [usersRow, postsRow, pendRow, wdRow, depRow, balRow] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS n FROM users").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE status = 'active'").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM task_submissions WHERE status = 'review'").first(),
    env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_fcfa),0) AS s FROM transactions WHERE type='withdraw' AND status='pending'").first(),
    env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_fcfa),0) AS s FROM transactions WHERE type='deposit' AND status='pending'").first(),
    env.DB.prepare("SELECT COALESCE(SUM(balance_fcfa),0) AS s FROM users").first(),
  ]);

  const text =
    `<b>📊 Tableau de bord Kredo.</b>\n\n` +
    `👥 Membres inscrits : <b>${usersRow?.n || 0}</b>\n` +
    `🗂 Annonces actives : <b>${postsRow?.n || 0}</b>\n` +
    `⏳ Preuves à valider : <b>${pendRow?.n || 0}</b>\n` +
    `💸 Retraits en attente : <b>${wdRow?.n || 0}</b> (${formatFcfa(wdRow?.s || 0)})\n` +
    `⬆️ Dépôts en attente : <b>${depRow?.n || 0}</b> (${formatFcfa(depRow?.s || 0)})\n` +
    `🏦 Solde global membres : <b>${formatFcfa(balRow?.s || 0)}</b>`;

  await editOrSend(env, chatId, messageId, text, mainMenuMarkup());
}

async function showPosts(env, chatId, messageId = null) {
  const { results } = await env.DB.prepare(
    "SELECT id, title, reward_fcfa, spots_left, spots_total, status, cat FROM posts WHERE status != 'deleted' ORDER BY id DESC LIMIT 12"
  ).all();

  if (!results || !results.length) {
    return editOrSend(env, chatId, messageId, "Aucune publication active.", mainMenuMarkup());
  }

  for (const p of results.slice(0, 12)) {
    const badge = p.status === "active" ? "🟢" : "⏸";
    const text =
      `${badge} <b>#${p.id} — ${escapeTg(p.title)}</b>\n` +
      `Catégorie : ${escapeTg(p.cat)} · Gain : <b>${formatFcfa(p.reward_fcfa)}</b>\n` +
      `Places : ${p.spots_left} / ${p.spots_total}`;
    await sendMsg(env, chatId, text, {
      inline_keyboard: [
        [
          {
            text: p.status === "active" ? "⏸ Pause" : "▶️ Activer",
            callback_data: `post:toggle:${p.id}`,
          },
          { text: "✏️ Modifier", callback_data: `post:edit:${p.id}` },
        ],
        [
          { text: "+5 places", callback_data: `post:addspots:${p.id}` },
          { text: "🗑 Suppr.", callback_data: `post:del:${p.id}` },
        ],
      ],
    });
  }
}

async function showPendingTask(env, chatId, messageId = null) {
  const task = await env.DB.prepare(
    `SELECT t.*, u.member_code, u.name AS user_name
     FROM task_submissions t
     JOIN users u ON u.id = t.user_id
     WHERE t.status = 'review'
     ORDER BY t.id ASC LIMIT 1`
  ).first();

  if (!task) {
    return editOrSend(env, chatId, messageId, "✅ Aucune preuve en attente de validation.", mainMenuMarkup());
  }

  const text =
    `<b>⏳ Preuve #${task.id}</b>\n` +
    `Membre : <b>${escapeTg(task.user_name)}</b> (${escapeTg(task.member_code)})\n` +
    `Mission : ${escapeTg(task.title)}\n` +
    `Récompense : <b>${formatFcfa(task.reward_fcfa)}</b>\n` +
    `Attendu : ${escapeTg(task.proof_label)}\n` +
    `Preuve reçue : <code>${escapeTg(task.proof_text || "")}</code>`;

  await editOrSend(env, chatId, messageId, text, {
    inline_keyboard: [
      [
        { text: "✅ Approuver", callback_data: `task:approve:${task.id}` },
        { text: "❌ Refuser", callback_data: `task:reject:${task.id}` },
      ],
      [{ text: "↩️ Menu", callback_data: "menu:home" }],
    ],
  });
}

async function approveTask(env, adminId, taskId) {
  const task = await env.DB.prepare(
    "SELECT * FROM task_submissions WHERE id = ? AND status = 'review'"
  )
    .bind(taskId)
    .first();
  if (!task) return { ok: false, msg: "Tâche introuvable ou déjà traitée." };

  await env.DB.prepare(
    "UPDATE task_submissions SET status = 'approved', reviewed_at = datetime('now') WHERE id = ?"
  )
    .bind(taskId)
    .run();

  await env.DB.prepare(
    "UPDATE users SET balance_fcfa = balance_fcfa + ?, daily_completed = daily_completed + 1, updated_at = datetime('now') WHERE id = ?"
  )
    .bind(task.reward_fcfa, task.user_id)
    .run();

  await env.DB.prepare(
    "INSERT INTO ledger (user_id, label, amount_fcfa, ref) VALUES (?, ?, ?, ?)"
  )
    .bind(task.user_id, `Mission validée : ${task.title}`, task.reward_fcfa, `TSK-${task.id}`)
    .run();

  await logAdmin(env, adminId, "approve_task", `task#${task.id}`, `+${task.reward_fcfa} FCFA`);
  return { ok: true, msg: `✅ Preuve #${task.id} approuvée (+${formatFcfa(task.reward_fcfa)}).` };
}

async function rejectTask(env, adminId, taskId, reason = "Preuve non conforme") {
  const task = await env.DB.prepare(
    "SELECT * FROM task_submissions WHERE id = ? AND status = 'review'"
  )
    .bind(taskId)
    .first();
  if (!task) return { ok: false, msg: "Tâche introuvable ou déjà traitée." };

  await env.DB.prepare(
    "UPDATE task_submissions SET status = 'rejected', reject_reason = ?, reviewed_at = datetime('now') WHERE id = ?"
  )
    .bind(reason, taskId)
    .run();

  await logAdmin(env, adminId, "reject_task", `task#${task.id}`, reason);
  return { ok: true, msg: `❌ Preuve #${task.id} refusée (${reason}).` };
}

async function showWithdraws(env, chatId) {
  const { results } = await env.DB.prepare(
    `SELECT tx.*, u.member_code, u.name AS user_name
     FROM transactions tx
     JOIN users u ON u.id = tx.user_id
     WHERE tx.type = 'withdraw' AND tx.status = 'pending'
     ORDER BY tx.id ASC LIMIT 10`
  ).all();

  if (!results || !results.length) {
    return sendMsg(env, chatId, "✅ Aucun retrait en attente.", mainMenuMarkup());
  }

  for (const tx of results) {
    const text =
      `<b>💸 Retrait ${escapeTg(tx.ref)}</b>\n` +
      `Membre : ${escapeTg(tx.user_name)} (${escapeTg(tx.member_code)})\n` +
      `Réseau : <b>${escapeTg(tx.method.toUpperCase())}</b> · ${escapeTg(tx.phone)}\n` +
      `Brut : ${formatFcfa(tx.amount_fcfa)} · Frais : ${formatFcfa(tx.fee_fcfa)}\n` +
      `<b>Net à envoyer : ${formatFcfa(tx.net_amount_fcfa)}</b>`;
    await sendMsg(env, chatId, text, {
      inline_keyboard: [
        [
          { text: "✅ Marquer payé", callback_data: `wd:approve:${tx.id}` },
          { text: "❌ Refuser & rembourser", callback_data: `wd:reject:${tx.id}` },
        ],
      ],
    });
  }
}

async function showDeposits(env, chatId) {
  const { results } = await env.DB.prepare(
    `SELECT tx.*, u.member_code, u.name AS user_name
     FROM transactions tx
     JOIN users u ON u.id = tx.user_id
     WHERE tx.type = 'deposit' AND tx.status = 'pending'
     ORDER BY tx.id ASC LIMIT 10`
  ).all();

  if (!results || !results.length) {
    return sendMsg(env, chatId, "✅ Aucun dépôt en attente.", mainMenuMarkup());
  }

  for (const tx of results) {
    const text =
      `<b>⬆️ Dépôt ${escapeTg(tx.ref)}</b>\n` +
      `Membre : ${escapeTg(tx.user_name)} (${escapeTg(tx.member_code)})\n` +
      `Réseau : <b>${escapeTg(tx.method.toUpperCase())}</b> · ${escapeTg(tx.phone)}\n` +
      `Classe visée : <b>Classe ${String(tx.target_class || 2).padStart(2, "0")}</b>\n` +
      `Montant : <b>${formatFcfa(tx.amount_fcfa)}</b>`;
    await sendMsg(env, chatId, text, {
      inline_keyboard: [
        [
          { text: "✅ Valider classe", callback_data: `dep:approve:${tx.id}` },
          { text: "❌ Refuser", callback_data: `dep:reject:${tx.id}` },
        ],
      ],
    });
  }
}

async function showConfig(env, chatId, messageId = null) {
  const s = await getAllSettings(env);
  const maint = s.maintenance_mode === "1";
  const text =
    `<b>⚙️ Configuration Kredo.</b>\n\n` +
    `• Maintenance : <b>${maint ? "ON 🔴" : "OFF 🟢"}</b>\n` +
    `• Frais retrait : <b>${escapeTg(s.withdraw_fee_pct || "5")} %</b>\n` +
    `• Délai anti-fraude : <b>${escapeTg(s.anti_fraud_seconds || "12")} s</b>\n` +
    `• Orange Money : <code>${escapeTg(s.orange_number || "")}</code>\n` +
    `• Wave : <code>${escapeTg(s.wave_number || "")}</code>\n` +
    `• Modèle IA : <code>${escapeTg(s.ai_model || "@cf/meta/llama-3.2-3b-instruct")}</code>\n\n` +
    `<i>Modifier numéros :</i> <code>/setnumbers +22607... +22605...</code>`;

  await editOrSend(env, chatId, messageId, text, {
    inline_keyboard: [
      [
        {
          text: maint ? "🟢 Désactiver maintenance" : "🔴 Activer maintenance",
          callback_data: "cfg:toggle_maint",
        },
      ],
      [{ text: "↩️ Menu", callback_data: "menu:home" }],
    ],
  });
}

async function showUsers(env, chatId, messageId = null, page = 0) {
  const perPage = 10;
  const safePage = Math.max(0, Number(page) || 0);
  const offset = safePage * perPage;
  const totalRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
  const total = totalRow?.n || 0;
  const { results } = await env.DB.prepare(
    "SELECT id, member_code, name, phone, class_level, balance_fcfa, status FROM users ORDER BY id DESC LIMIT ? OFFSET ?"
  ).bind(perPage, offset).all();

  if (!results || !results.length) {
    return editOrSend(env, chatId, messageId, "Aucun membre inscrit.", mainMenuMarkup());
  }

  const lines = results.map((u) => {
    const badge = u.status === "banned" ? "🚫" : "🟢";
    return (
      `${badge} <b>#${u.id}</b> · <code>${escapeTg(u.member_code)}</code> — <b>${escapeTg(u.name)}</b>\n` +
      `   Tél : <code>${escapeTg(u.phone || "-")}</code> · Cl.${String(u.class_level).padStart(2, "0")} · <b>${formatFcfa(u.balance_fcfa)}</b>`
    );
  });

  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const navRow = [];
  if (safePage > 0) navRow.push({ text: "⬅️ Préc.", callback_data: `menu:users:${safePage - 1}` });
  if (safePage + 1 < totalPages) navRow.push({ text: "Suiv. ➡️", callback_data: `menu:users:${safePage + 1}` });

  const keyboard = [];
  if (navRow.length) keyboard.push(navRow);
  keyboard.push([{ text: "↩️ Menu", callback_data: "menu:home" }]);

  return editOrSend(
    env,
    chatId,
    messageId,
    `<b>👥 Membres (${total}) — Page ${safePage + 1}/${totalPages}</b>\n\n${lines.join("\n\n")}`,
    { inline_keyboard: keyboard }
  );
}

async function showEditPostMenu(env, chatId, postId, messageId = null) {
  const p = await env.DB.prepare(
    "SELECT id, title, reward_fcfa, spots_left, spots_total, status FROM posts WHERE id = ? AND status != 'deleted'"
  ).bind(postId).first();
  if (!p) {
    return editOrSend(env, chatId, messageId, `Annonce #${postId} introuvable.`, mainMenuMarkup());
  }
  const text =
    `<b>✏️ Modifier l'annonce #${p.id}</b>\n` +
    `Titre : <b>${escapeTg(p.title)}</b>\n` +
    `Gain : <b>${formatFcfa(p.reward_fcfa)}</b> · Places : ${p.spots_left}/${p.spots_total}\n\n` +
    `Choisis le champ à modifier :`;
  return editOrSend(env, chatId, messageId, text, {
    inline_keyboard: [
      [
        { text: "Titre", callback_data: `epfield:${p.id}:title` },
        { text: "Description", callback_data: `epfield:${p.id}:description` },
      ],
      [
        { text: "Gain FCFA", callback_data: `epfield:${p.id}:reward_fcfa` },
        { text: "Lien", callback_data: `epfield:${p.id}:link` },
      ],
      [
        { text: "Image URL", callback_data: `epfield:${p.id}:photo_url` },
        { text: "Preuve demandée", callback_data: `epfield:${p.id}:proof_label` },
      ],
      [
        { text: "Places totales", callback_data: `epfield:${p.id}:spots_total` },
        { text: "↩️ Menu", callback_data: "menu:home" },
      ],
    ],
  });
}

async function handleEditPostWizard(env, chatId, adminId, msg) {
  const st = await getBotState(env, chatId);
  if (!st || st.flow !== "editpost") return false;

  const text = String(msg.text || "").trim();
  if (text === "/cancel") {
    await clearBotState(env, chatId);
    await sendMsg(env, chatId, "Modification annulée.", mainMenuMarkup());
    return true;
  }

  const postId = Number(st.payload?.postId || 0);
  const field = st.step;
  const allowed = {
    title: "title",
    description: "description",
    reward_fcfa: "reward_fcfa",
    link: "link",
    photo_url: "photo_url",
    proof_label: "proof_label",
    spots_total: "spots_total",
  };
  if (!postId || !allowed[field]) {
    await clearBotState(env, chatId);
    return false;
  }

  if (field === "reward_fcfa") {
    const val = Math.max(0, Math.round(Number(text.replace(/[^0-9]/g, ""))));
    if (!Number.isFinite(val)) {
      await sendMsg(env, chatId, "Envoie un montant numérique valide en FCFA (ex: 300).");
      return true;
    }
    await env.DB.prepare("UPDATE posts SET reward_fcfa = ?, updated_at = datetime('now') WHERE id = ?").bind(val, postId).run();
    await logAdmin(env, adminId, "edit_post", `post#${postId}`, `reward=${val}`);
  } else if (field === "spots_total") {
    const val = Math.max(1, Math.round(Number(text.replace(/[^0-9]/g, ""))));
    await env.DB.prepare("UPDATE posts SET spots_total = ?, spots_left = ?, updated_at = datetime('now') WHERE id = ?").bind(val, val, postId).run();
    await logAdmin(env, adminId, "edit_post", `post#${postId}`, `spots=${val}`);
  } else {
    await env.DB.prepare(`UPDATE posts SET ${allowed[field]} = ?, updated_at = datetime('now') WHERE id = ?`).bind(text, postId).run();
    await logAdmin(env, adminId, "edit_post", `post#${postId}`, `${field} mis à jour`);
  }

  await clearBotState(env, chatId);
  await sendMsg(env, chatId, `✅ Annonce <b>#${postId}</b> mise à jour (<code>${field}</code>).`, {
    inline_keyboard: [[
      { text: "✏️ Modifier un autre champ", callback_data: `post:edit:${postId}` },
      { text: "↩️ Menu", callback_data: "menu:home" },
    ]],
  });
  return true;
}

async function handleNewPostWizard(env, chatId, msg) {
  const st = await getBotState(env, chatId);
  if (!st || st.flow !== "newpost") return false;

  const text = String(msg.text || "").trim();
  const data = { ...(st.payload || {}) };

  if (text === "/cancel") {
    await clearBotState(env, chatId);
    await sendMsg(env, chatId, "Création d'annonce annulée.", mainMenuMarkup());
    return true;
  }

  switch (st.step) {
    case "title":
      if (!text) return sendMsg(env, chatId, "Envoie un titre valide."), true;
      data.title = text.slice(0, 120);
      await setBotState(env, chatId, "newpost", "author", data);
      await sendMsg(env, chatId, "2/8 — Quel est le <b>nom de l'éditeur</b> ? (ex: <code>Studio Kredo.</code>)");
      return true;

    case "author":
      data.author = (text || "Maison Kredo.").slice(0, 60);
      data.initials = data.author.charAt(0).toUpperCase() || "K";
      await setBotState(env, chatId, "newpost", "cat", data);
      await sendMsg(env, chatId, "3/8 — Choisis la <b>catégorie</b> :", {
        inline_keyboard: [
          [
            { text: "Canal", callback_data: "npcat:canal" },
            { text: "Vidéo", callback_data: "npcat:video" },
          ],
          [
            { text: "Article / Web", callback_data: "npcat:web" },
            { text: "VIP", callback_data: "npcat:vip" },
          ],
        ],
      });
      return true;

    case "description":
      data.description = text.slice(0, 400);
      await setBotState(env, chatId, "newpost", "proof_label", data);
      await sendMsg(env, chatId, "5/8 — Quelle <b>preuve texte</b> le membre doit fournir ? (ex: <code>Pseudo Telegram</code>)");
      return true;

    case "proof_label":
      data.proof_label = text.slice(0, 120);
      await setBotState(env, chatId, "newpost", "link", data);
      await sendMsg(env, chatId, "6/8 — Envoie le <b>lien cible</b> (commençant par <code>https://</code>)");
      return true;

    case "link": {
      const clean = sanitizeUrl(text);
      if (!clean) {
        await sendMsg(env, chatId, "Lien invalide. Il doit commencer par <code>https://</code>.");
        return true;
      }
      data.link = clean;
      await setBotState(env, chatId, "newpost", "photo_url", data);
      await sendMsg(
        env,
        chatId,
        "7/8 — Envoie l'<b>URL HTTPS de l'image</b> (ou tape <code>skip</code> pour utiliser l'image par défaut)."
      );
      return true;
    }

    case "photo_url": {
      if (text.toLowerCase() === "skip") {
        data.photo_url = "https://images.unsplash.com/photo-1557804506-669a67965ba0?auto=format&fit=crop&w=900&q=80";
      } else {
        const clean = sanitizeUrl(text);
        data.photo_url =
          clean 

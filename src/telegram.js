```javascript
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
          clean || "https://images.unsplash.com/photo-1557804506-669a67965ba0?auto=format&fit=crop&w=900&q=80";
      }
      await setBotState(env, chatId, "newpost", "reward", data);
      await sendMsg(
        env,
        chatId,
        "8/8 — Envoie la <b>récompense en FCFA</b> et le <b>nombre de places</b> séparés par un espace.\nExemple : <code>300 40</code>"
      );
      return true;
    }

    case "reward": {
      const parts = text.split(/\s+/);
      const reward = Math.max(50, Math.floor(Number(parts[0] || 0)));
      const spots = Math.max(1, Math.floor(Number(parts[1] || 30)));
      if (!Number.isFinite(reward) || reward <= 0) {
        await sendMsg(env, chatId, "Format invalide. Exemple : <code>300 40</code>");
        return true;
      }
      const cat = CAT_TAGS[data.cat] ? data.cat : "web";
      const tag = CAT_TAGS[cat];
      const ins = await env.DB.prepare(
        `INSERT INTO posts (cat, tag, author, initials, duration, title, description, link, proof_label, photo_url, reward_fcfa, spots_left, spots_total, likes_count, min_class, status)
         VALUES (?, ?, ?, ?, '~30s', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 'active')`
      )
        .bind(
          cat,
          tag,
          data.author,
          data.initials,
          data.title,
          data.description,
          data.link,
          data.proof_label,
          data.photo_url,
          reward,
          spots,
          spots
        )
        .run();

      await clearBotState(env, chatId);
      await logAdmin(env, chatId, "new_post", `post#${ins.meta.last_row_id}`, `${data.title} (${reward} FCFA)`);
      await sendMsg(
        env,
        chatId,
        `✅ <b>Annonce #${ins.meta.last_row_id} publiée !</b>\n${escapeTg(data.title)}\nGain : <b>${formatFcfa(reward)}</b> · Places : <b>${spots}</b>`,
        mainMenuMarkup()
      );
      return true;
    }

    default:
      await clearBotState(env, chatId);
      return false;
  }
}

export async function handleTelegramWebhook(request, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.ADMIN_CHAT_ID) {
    return new Response("Telegram secrets missing", { status: 200 });
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("Invalid JSON", { status: 200 });
  }

  const adminId = String(env.ADMIN_CHAT_ID).trim();

  // CALLBACK BUTTONS
  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = String(cq.message?.chat?.id || cq.from?.id || "");
    const messageId = cq.message?.message_id;
    const data = String(cq.data || "");

    if (String(cq.from?.id || "") !== adminId) {
      return new Response("Forbidden", { status: 200 });
    }

    await tgCall(env, "answerCallbackQuery", { callback_query_id: cq.id });

    if (data === "menu:home") {
      await editOrSend(env, chatId, messageId, "<b>🏛 Centre de contrôle Kredo.</b>\nChoisis une action :", mainMenuMarkup());
    } else if (data === "menu:stats") {
      await showStats(env, chatId, messageId);
    } else if (data === "menu:posts") {
      await showPosts(env, chatId, messageId);
    } else if (data === "menu:pending") {
      await showPendingTask(env, chatId, messageId);
    } else if (data === "menu:withdraws") {
      await showWithdraws(env, chatId);
    } else if (data === "menu:deposits") {
      await showDeposits(env, chatId);
    } else if (data === "menu:config") {
      await showConfig(env, chatId, messageId);
    } else if (data === "menu:newpost") {
      await setBotState(env, chatId, "newpost", "title", {});
      await sendMsg(env, chatId, "<b>📝 Nouvelle annonce</b> (<code>/cancel</code> pour annuler)\n\n1/8 — Envoie le <b>titre</b> de la mission :");
    } else if (data.startsWith("menu:users:")) {
      const page = Number(data.split(":")[2] || 0);
      await showUsers(env, chatId, messageId, page);
    } else if (data.startsWith("post:edit:")) {
      const id = Number(data.split(":")[2]);
      await showEditPostMenu(env, chatId, id, messageId);
    } else if (data.startsWith("epfield:")) {
      const [, idStr, field] = data.split(":");
      const postId = Number(idStr);
      await setBotState(env, chatId, "editpost", field, { postId });
      await editOrSend(env, chatId, messageId, `✏️ Envoie la nouvelle valeur pour <b>${escapeTg(field)}</b> de l'annonce <b>#${postId}</b> (<code>/cancel</code> pour annuler) :`);
    } else if (data === "posts:clear:confirm") {
      await env.DB.prepare("UPDATE posts SET status = 'deleted', updated_at = datetime('now') WHERE status != 'deleted'").run();
      await logAdmin(env, adminId, "clear_posts", "posts", "all deleted");
      await editOrSend(env, chatId, messageId, "🗑 Toutes les anciennes publications ont été supprimées.\nTu peux maintenant ajouter tes nouvelles annonces avec <code>/newpost</code>.", mainMenuMarkup());
    } else if (data === "menu:logs") {
      const { results } = await env.DB.prepare(
        "SELECT action, target, details, created_at FROM admin_logs ORDER BY id DESC LIMIT 10"
      ).all();
      const lines = (results || []).map(
        (l) => `• <b>${escapeTg(l.action)}</b> ${escapeTg(l.target)} — ${escapeTg(l.details)}`
      );
      await editOrSend(
        env,
        chatId,
        messageId,
        lines.length ? `<b>📜 Dernières actions</b>\n\n${lines.join("\n")}` : "Aucun log pour l'instant.",
        mainMenuMarkup()
      );
    } else if (data.startsWith("npcat:")) {
      const cat = data.split(":")[1];
      const st = await getBotState(env, chatId);
      if (st && st.flow === "newpost") {
        await setBotState(env, chatId, "newpost", "description", { ...st.payload, cat });
        await sendMsg(env, chatId, `Catégorie : <b>${escapeTg(cat)}</b>\n\n4/8 — Envoie la <b>description</b> (consigne courte) :`);
      }
    } else if (data.startsWith("post:toggle:")) {
      const id = Number(data.split(":")[2]);
      const p = await env.DB.prepare("SELECT status FROM posts WHERE id = ?").bind(id).first();
      if (p) {
        const next = p.status === "active" ? "paused" : "active";
        await env.DB.prepare("UPDATE posts SET status = ?, updated_at = datetime('now') WHERE id = ?").bind(next, id).run();
        await logAdmin(env, adminId, "toggle_post", `post#${id}`, next);
        await editOrSend(env, chatId, messageId, `Annonce #${id} passée en <b>${next}</b>.`);
      }
    } else if (data.startsWith("post:addspots:")) {
      const id = Number(data.split(":")[2]);
      await env.DB.prepare("UPDATE posts SET spots_left = spots_left + 5, spots_total = spots_total + 5 WHERE id = ?").bind(id).run();
      await logAdmin(env, adminId, "add_spots", `post#${id}`, "+5");
      await editOrSend(env, chatId, messageId, `✅ +5 places ajoutées à l'annonce #${id}.`);
    } else if (data.startsWith("post:del:")) {
      const id = Number(data.split(":")[2]);
      await env.DB.prepare("UPDATE posts SET status = 'deleted', updated_at = datetime('now') WHERE id = ?").bind(id).run();
      await logAdmin(env, adminId, "delete_post", `post#${id}`, "deleted");
      await editOrSend(env, chatId, messageId, `🗑 Annonce #${id} supprimée.`);
    } else if (data.startsWith("task:approve:")) {
      const id = Number(data.split(":")[2]);
      const r = await approveTask(env, adminId, id);
      await editOrSend(env, chatId, messageId, r.msg);
      await showPendingTask(env, chatId);
    } else if (data.startsWith("task:reject:")) {
      const id = Number(data.split(":")[2]);
      const r = await rejectTask(env, adminId, id);
      await editOrSend(env, chatId, messageId, r.msg);
      await showPendingTask(env, chatId);
    } else if (data.startsWith("wd:approve:")) {
      const id = Number(data.split(":")[2]);
      await env.DB.prepare("UPDATE transactions SET status = 'approved', updated_at = datetime('now') WHERE id = ? AND status = 'pending'").bind(id).run();
      await logAdmin(env, adminId, "approve_withdraw", `tx#${id}`, "paid");
      await editOrSend(env, chatId, messageId, `✅ Retrait #${id} marqué comme <b>payé</b>.`);
    } else if (data.startsWith("wd:reject:")) {
      const id = Number(data.split(":")[2]);
      const tx = await env.DB.prepare("SELECT * FROM transactions WHERE id = ? AND type='withdraw' AND status='pending'").bind(id).first();
      if (tx) {
        await env.DB.prepare("UPDATE transactions SET status = 'rejected', updated_at = datetime('now') WHERE id = ?").bind(id).run();
        await env.DB.prepare("UPDATE users SET balance_fcfa = balance_fcfa + ? WHERE id = ?").bind(tx.amount_fcfa, tx.user_id).run();
        await env.DB.prepare("INSERT INTO ledger (user_id, label, amount_fcfa, ref) VALUES (?, ?, ?, ?)").bind(tx.user_id, "Remboursement retrait refusé", tx.amount_fcfa, tx.ref).run();
        await logAdmin(env, adminId, "reject_withdraw", `tx#${id}`, `refund ${tx.amount_fcfa}`);
        await editOrSend(env, chatId, messageId, `❌ Retrait #${id} refusé et <b>remboursé</b> (${formatFcfa(tx.amount_fcfa)}).`);
      }
    } else if (data.startsWith("dep:approve:")) {
      const id = Number(data.split(":")[2]);
      const tx = await env.DB.prepare("SELECT * FROM transactions WHERE id = ? AND type='deposit' AND status='pending'").bind(id).first();
      if (tx) {
        const target = Math.max(2, Math.min(10, Number(tx.target_class || 2)));
        await env.DB.prepare("UPDATE transactions SET status = 'approved', updated_at = datetime('now') WHERE id = ?").bind(id).run();
        await env.DB.prepare("UPDATE users SET class_level = ?, updated_at = datetime('now') WHERE id = ?").bind(target, tx.user_id).run();
        await env.DB.prepare("INSERT INTO ledger (user_id, label, amount_fcfa, ref) VALUES (?, ?, ?, ?)").bind(tx.user_id, `Passage Classe ${String(target).padStart(2, "0")}`, tx.amount_fcfa, tx.ref).run();
        await logAdmin(env, adminId, "approve_deposit", `tx#${id}`, `class ${target}`);
        await editOrSend(env, chatId, messageId, `✅ Dépôt #${id} validé — membre passé <b>Classe ${String(target).padStart(2, "0")}</b>.`);
      }
    } else if (data.startsWith("dep:reject:")) {
      const id = Number(data.split(":")[2]);
      await env.DB.prepare("UPDATE transactions SET status = 'rejected', updated_at = datetime('now') WHERE id = ? AND status = 'pending'").bind(id).run();
      await logAdmin(env, adminId, "reject_deposit", `tx#${id}`, "rejected");
      await editOrSend(env, chatId, messageId, `❌ Dépôt #${id} refusé.`);
    } else if (data === "cfg:toggle_maint") {
      const s = await getAllSettings(env);
      const next = s.maintenance_mode === "1" ? "0" : "1";
      await setSetting(env, "maintenance_mode", next);
      await logAdmin(env, adminId, "toggle_maintenance", "settings", next);
      await showConfig(env, chatId, messageId);
    }

    return new Response("OK", { status: 200 });
  }

  // MESSAGES TEXTE
  const msg = update.message;
  if (!msg) return new Response("OK", { status: 200 });

  const chatId = String(msg.chat?.id || "");
  const fromId = String(msg.from?.id || "");
  if (fromId !== adminId) {
    // Sécurité stricte : aucune réponse aux non-admins
    return new Response("OK", { status: 200 });
  }

  const text = String(msg.text || "").trim();
  const [cmdRaw, ...args] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase().split("@")[0];

  // Si un assistant /newpost est en cours et que ce n'est pas une autre commande
  if (!cmd.startsWith("/") || cmd === "/cancel") {
    const handledEdit = await handleEditPostWizard(env, chatId, adminId, msg);
    if (handledEdit) return new Response("OK", { status: 200 });
    const handled = await handleNewPostWizard(env, chatId, msg);
    if (handled) return new Response("OK", { status: 200 });
  }

  if (cmd === "/start" || cmd === "/menu") {
    await sendMsg(env, chatId, "<b>🏛 Centre de contrôle Kredo.</b>\nPilote tout ton écosystème depuis Telegram :", mainMenuMarkup());
  } else if (cmd === "/stats") {
    await showStats(env, chatId);
  } else if (cmd === "/newpost") {
    await setBotState(env, chatId, "newpost", "title", {});
    await sendMsg(env, chatId, "<b>📝 Nouvelle annonce</b> (<code>/cancel</code> pour annuler)\n\n1/8 — Envoie le <b>titre</b> de la mission :");
  } else if (cmd === "/posts") {
    await showPosts(env, chatId);
  } else if (cmd === "/delpost" && args[0]) {
    const id = Number(args[0]);
    await env.DB.prepare("UPDATE posts SET status = 'deleted' WHERE id = ?").bind(id).run();
    await logAdmin(env, adminId, "delete_post", `post#${id}`, "cmd");
    await sendMsg(env, chatId, `🗑 Annonce #${id} supprimée.`);
  } else if (cmd === "/pending") {
    await showPendingTask(env, chatId);
  } else if (cmd === "/approve" && args[0]) {
    const r = await approveTask(env, adminId, Number(args[0]));
    await sendMsg(env, chatId, r.msg);
  } else if (cmd === "/reject" && args[0]) {
    const reason = args.slice(1).join(" ") || "Preuve non conforme";
    const r = await rejectTask(env, adminId, Number(args[0]), reason);
    await sendMsg(env, chatId, r.msg);
  } else if (cmd === "/withdraws") {
    await showWithdraws(env, chatId);
  } else if (cmd === "/deposits") {
    await showDeposits(env, chatId);
  } else if (cmd === "/config") {
    await showConfig(env, chatId);
  } else if (cmd === "/setnumbers" && args.length >= 2) {
    await setSetting(env, "orange_number", args[0]);
    await setSetting(env, "wave_number", args[1]);
    await logAdmin(env, adminId, "set_numbers", "kredopay", `${args[0]} / ${args[1]}`);
    await sendMsg(env, chatId, `✅ Numéros Kredo Pay mis à jour :\n• Orange : <code>${escapeTg(args[0])}</code>\n• Wave : <code>${escapeTg(args[1])}</code>`);
  } else if (cmd === "/user" && args[0]) {
    const u = await findUser(env, args[0]);
    if (!u) return sendMsg(env, chatId, "Membre introuvable."), new Response("OK", { status: 200 });
    await sendMsg(
      env,
      chatId,
      `<b>👤 ${escapeTg(u.name)}</b> (${escapeTg(u.member_code)})\n` +
        `Tél : <code>${escapeTg(u.phone || "-")}</code>\n` +
        `Classe : <b>${String(u.class_level).padStart(2, "0")}</b>\n` +
        `Solde : <b>${formatFcfa(u.balance_fcfa)}</b>\n` +
        `Tâches du jour : ${u.daily_completed} · Série : ${u.streak_days} j\n` +
        `Statut : <b>${escapeTg(u.status)}</b>`
    );
  } else if (cmd === "/setclass" && args.length >= 2) {
    const u = await findUser(env, args[0]);
    const lvl = Math.max(1, Math.min(10, Math.floor(Number(args[1]))));
    if (!u) return sendMsg(env, chatId, "Membre introuvable."), new Response("OK", { status: 200 });
    await env.DB.prepare("UPDATE users SET class_level = ?, updated_at = datetime('now') WHERE id = ?").bind(lvl, u.id).run();
    await logAdmin(env, adminId, "set_class", u.member_code, `class ${lvl}`);
    await sendMsg(env, chatId, `✅ <b>${escapeTg(u.member_code)}</b> est maintenant en <b>Classe ${String(lvl).padStart(2, "0")}</b>.`);
  } else if (cmd === "/balance" && args.length >= 2) {
    const u = await findUser(env, args[0]);
    const delta = Math.round(Number(args[1]));
    if (!u || !Number.isFinite(delta)) return sendMsg(env, chatId, "Usage : <code>/balance KRD-1234 +500</code>"), new Response("OK", { status: 200 });
    await env.DB.prepare("UPDATE users SET balance_fcfa = MAX(0, balance_fcfa + ?), updated_at = datetime('now') WHERE id = ?").bind(delta, u.id).run();
    await env.DB.prepare("INSERT INTO ledger (user_id, label, amount_fcfa, ref) VALUES (?, ?, ?, ?)").bind(u.id, "Ajustement admin", delta, "ADM").run();
    await logAdmin(env, adminId, "adjust_balance", u.member_code, `${delta >= 0 ? "+" : ""}${delta} FCFA`);
    await sendMsg(env, chatId, `✅ Solde de <b>${escapeTg(u.member_code)}</b> ajusté de <b>${delta >= 0 ? "+" : ""}${formatFcfa(delta)}</b>.`);
  } else if ((cmd === "/ban" || cmd === "/unban") && args[0]) {
    const u = await findUser(env, args[0]);
    if (!u) return sendMsg(env, chatId, "Membre introuvable."), new Response("OK", { status: 200 });
    const next = cmd === "/ban" ? "banned" : "active";
    await env.DB.prepare("UPDATE users SET status = ?, updated_at = datetime('now') WHERE id = ?").bind(next, u.id).run();
    await logAdmin(env, adminId, cmd.slice(1), u.member_code, next);
    await sendMsg(env, chatId, `${next === "banned" ? "🚫" : "✅"} <b>${escapeTg(u.member_code)}</b> → statut <b>${next}</b>.`);
  } else if (cmd === "/broadcast" && args.length) {
    const message = args.join(" ");
    const { results } = await env.DB.prepare("SELECT telegram_id FROM users WHERE status='active' AND telegram_id IS NOT NULL").all();
    let sent = 0;
    for (const r of results || []) {
      const resp = await sendMsg(env, r.telegram_id, `<b>📢 Annonce Kredo.</b>\n\n${escapeTg(message)}`);
      if (resp?.ok) sent++;
    }
    await logAdmin(env, adminId, "broadcast", "users", `${sent} envoyés`);
    await sendMsg(env, chatId, `📢 Message envoyé à <b>${sent}</b> membre(s) lié(s) sur Telegram.`);
  } else if (cmd === "/users") {
    await showUsers(env, chatId, null, 0);
  } else if (cmd === "/editpost" && args[0]) {
    await showEditPostMenu(env, chatId, Number(args[0]), null);
  } else if (cmd === "/clearposts") {
    await sendMsg(env, chatId, "⚠️ Confirmer la suppression de <b>TOUTES</b> les publications actuelles ?", {
      inline_keyboard: [[
        { text: "🗑 Oui, tout supprimer", callback_data: "posts:clear:confirm" },
        { text: "Annuler", callback_data: "menu:home" },
      ]],
    });
  } else if (cmd === "/logs") {
    const { results } = await env.DB.prepare("SELECT action, target, details FROM admin_logs ORDER BY id DESC LIMIT 10").all();
    const lines = (results || []).map((l) => `• <b>${escapeTg(l.action)}</b> ${escapeTg(l.target)} — ${escapeTg(l.details)}`);
    await sendMsg(env, chatId, lines.length ? `<b>📜 Logs récents</b>\n\n${lines.join("\n")}` : "Aucun log.");
  } else {
    await sendMsg(
      env,
      chatId,
      "Commande inconnue. Envoie <code>/menu</code> pour ouvrir le centre de contrôle.\n\n" +
        "Raccourcis :\n• <code>/user KRD-XXXX</code>\n• <code>/setclass KRD-XXXX 2</code>\n• <code>/balance KRD-XXXX +500</code>\n• <code>/setnumbers +22607.. +22605..</code>\n• <code>/ban KRD-XXXX</code> / <code>/unban KRD-XXXX</code>"
    );
  }

  return new Response("OK", { status: 200 });
}
```

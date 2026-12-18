const CAT_TAGS = { canal: 'Canal', video: 'Vidéo', web: 'Article', vip: 'VIP' };

function formatFcfa(amount) {
  return `${Math.round(Number(amount) || 0).toLocaleString('fr-FR')} FCFA`;
}

function escapeTg(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sanitizeUrl(url) {
  const raw = String(url || '').trim();
  return raw.startsWith('https://') || raw.startsWith('http://') ? raw : '';
}

async function getAllSettings(env) {
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const r of results || []) map[r.key] = r.value;
  return map;
}

async function setSetting(env, key, value) {
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).bind(key, String(value)).run();
}

async function logAdmin(env, adminId, action, target = '', details = '') {
  try {
    await env.DB.prepare('INSERT INTO admin_logs (admin_id, action, target, details) VALUES (?, ?, ?, ?)')
      .bind(String(adminId), action, String(target || ''), String(details || '').slice(0, 400)).run();
  } catch {}
}

async function tgCall(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json().catch(() => ({ ok: false }));
}

async function sendMsg(env, chatId, text, replyMarkup = null) {
  const payload = { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgCall(env, 'sendMessage', payload);
}

async function editOrSend(env, chatId, messageId, text, replyMarkup = null) {
  if (!messageId) return sendMsg(env, chatId, text, replyMarkup);
  const payload = { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', disable_web_page_preview: true };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const r = await tgCall(env, 'editMessageText', payload);
  return r?.ok ? r : sendMsg(env, chatId, text, replyMarkup);
}

function mainMenuMarkup() {
  return {
    inline_keyboard: [
      [{ text: '📊 Stats', callback_data: 'menu:stats' }, { text: '📝 Nouvelle annonce', callback_data: 'menu:newpost' }],
      [{ text: '🗂 Publications', callback_data: 'menu:posts' }, { text: '✅ Preuves en attente', callback_data: 'menu:pending' }],
      [{ text: '💸 Retraits', callback_data: 'menu:withdraws' }, { text: '⬆️ Dépôts', callback_data: 'menu:deposits' }],
      [{ text: '⚙️ Config', callback_data: 'menu:config' }, { text: '📜 Logs', callback_data: 'menu:logs' }],
    ],
  };
}

async function getBotState(env, chatId) {
  const row = await env.DB.prepare('SELECT * FROM bot_state WHERE chat_id = ?').bind(String(chatId)).first();
  if (!row || !row.flow) return null;
  try {
    return { flow: row.flow, step: row.step, payload: JSON.parse(row.payload_json || '{}') };
  } catch {
    return null;
  }
}

async function setBotState(env, chatId, flow, step, payload = {}) {
  await env.DB.prepare(
    `INSERT INTO bot_state (chat_id, flow, step, payload_json, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(chat_id) DO UPDATE SET flow = excluded.flow, step = excluded.step, payload_json = excluded.payload_json, updated_at = datetime('now')`
  ).bind(String(chatId), flow, step, JSON.stringify(payload)).run();
}

async function clearBotState(env, chatId) {
  await env.DB.prepare('DELETE FROM bot_state WHERE chat_id = ?').bind(String(chatId)).run();
}

async function findUser(env, identifier) {
  const q = String(identifier || '').trim();
  if (!q) return null;
  if (/^\d+$/.test(q)) {
    return env.DB.prepare('SELECT * FROM users WHERE id = ? OR telegram_id = ? OR phone = ?').bind(Number(q), q, q).first();
  }
  return env.DB.prepare('SELECT * FROM users WHERE UPPER(member_code) = UPPER(?) OR phone = ?').bind(q, q).first();
}

async function showStats(env, chatId, messageId = null) {
  const [usersRow, postsRow, pendRow, wdRow, depRow, balRow] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM users').first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE status = 'active'").first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM task_submissions WHERE status = 'review'").first(),
    env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_fcfa),0) AS s FROM transactions WHERE type='withdraw' AND status='pending'").first(),
    env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_fcfa),0) AS s FROM transactions WHERE type='deposit' AND status='pending'").first(),
    env.DB.prepare('SELECT COALESCE(SUM(balance_fcfa),0) AS s FROM users').first(),
  ]);
  const text =
    `<b>📊 Tableau de bord Kredo.</b>\n\n` +
    `👥 Membres : <b>${usersRow?.n || 0}</b>\n` +
    `🗂 Annonces actives : <b>${postsRow?.n || 0}</b>\n` +
    `⏳ Preuves à valider : <b>${pendRow?.n || 0}</b>\n` +
    `💸 Retraits en attente : <b>${wdRow?.n || 0}</b> (${formatFcfa(wdRow?.s || 0)})\n` +
    `⬆️ Dépôts en attente : <b>${depRow?.n || 0}</b> (${formatFcfa(depRow?.s || 0)})\n` +
    `🏦 Solde global : <b>${formatFcfa(balRow?.s || 0)}</b>`;
  await editOrSend(env, chatId, messageId, text, mainMenuMarkup());
}

async function showPosts(env, chatId) {
  const { results } = await env.DB.prepare(
    "SELECT id, title, reward_fcfa, spots_left, spots_total, status, cat FROM posts WHERE status != 'deleted' ORDER BY id DESC LIMIT 6"
  ).all();
  if (!results?.length) return sendMsg(env, chatId, 'Aucune publication.', mainMenuMarkup());
  for (const p of results) {
    const text = `${p.status === 'active' ? '🟢' : '⏸'} <b>#${p.id} — ${escapeTg(p.title)}</b>\nGain : <b>${formatFcfa(p.reward_fcfa)}</b> · Places : ${p.spots_left}/${p.spots_total}`;
    await sendMsg(env, chatId, text, {
      inline_keyboard: [[
        { text: p.status === 'active' ? '⏸ Pause' : '▶️ Activer', callback_data: `post:toggle:${p.id}` },
        { text: '+5 places', callback_data: `post:addspots:${p.id}` },
        { text: '🗑 Suppr.', callback_data: `post:del:${p.id}` },
      ]],
    });
  }
}

async function showPendingTask(env, chatId, messageId = null) {
  const task = await env.DB.prepare(
    `SELECT t.*, u.member_code, u.name AS user_name FROM task_submissions t JOIN users u ON u.id = t.user_id WHERE t.status = 'review' ORDER BY t.id ASC LIMIT 1`
  ).first();
  if (!task) return editOrSend(env, chatId, messageId, '✅ Aucune preuve en attente.', mainMenuMarkup());
  const text =
    `<b>⏳ Preuve #${task.id}</b>\nMembre : <b>${escapeTg(task.user_name)}</b> (${escapeTg(task.member_code)})\n` +
    `Mission : ${escapeTg(task.title)}\nGain : <b>${formatFcfa(task.reward_fcfa)}</b>\n` +
    `Attendu : ${escapeTg(task.proof_label)}\nReçu : <code>${escapeTg(task.proof_text || '')}</code>`;
  await editOrSend(env, chatId, messageId, text, {
    inline_keyboard: [
      [{ text: '✅ Approuver', callback_data: `task:approve:${task.id}` }, { text: '❌ Refuser', callback_data: `task:reject:${task.id}` }],
      [{ text: '↩️ Menu', callback_data: 'menu:home' }],
    ],
  });
}

async function approveTask(env, adminId, taskId) {
  const task = await env.DB.prepare("SELECT * FROM task_submissions WHERE id = ? AND status = 'review'").bind(taskId).first();
  if (!task) return 'Tâche introuvable ou déjà traitée.';
  await env.DB.prepare("UPDATE task_submissions SET status = 'approved', reviewed_at = datetime('now') WHERE id = ?").bind(taskId).run();
  await env.DB.prepare("UPDATE users SET balance_fcfa = balance_fcfa + ?, daily_completed = daily_completed + 1, updated_at = datetime('now') WHERE id = ?").bind(task.reward_fcfa, task.user_id).run();
  await env.DB.prepare('INSERT INTO ledger (user_id, label, amount_fcfa, ref) VALUES (?, ?, ?, ?)').bind(task.user_id, `Mission validée : ${task.title}`, task.reward_fcfa, `TSK-${task.id}`).run();
  await logAdmin(env, adminId, 'approve_task', `task#${task.id}`, `+${task.reward_fcfa}`);
  return `✅ Preuve #${task.id} approuvée (+${formatFcfa(task.reward_fcfa)}).`;
}

async function rejectTask(env, adminId, taskId, reason = 'Preuve non conforme') {
  const task = await env.DB.prepare("SELECT * FROM task_submissions WHERE id = ? AND status = 'review'").bind(taskId).first();
  if (!task) return 'Tâche introuvable ou déjà traitée.';
  await env.DB.prepare("UPDATE task_submissions SET status = 'rejected', reject_reason = ?, reviewed_at = datetime('now') WHERE id = ?").bind(reason, taskId).run();
  await logAdmin(env, adminId, 'reject_task', `task#${task.id}`, reason);
  return `❌ Preuve #${task.id} refusée.`;
}

async function showWithdraws(env, chatId) {
  const { results } = await env.DB.prepare(
    `SELECT tx.*, u.member_code, u.name AS user_name FROM transactions tx JOIN users u ON u.id = tx.user_id WHERE tx.type='withdraw' AND tx.status='pending' ORDER BY tx.id ASC LIMIT 10`
  ).all();
  if (!results?.length) return sendMsg(env, chatId, '✅ Aucun retrait en attente.', mainMenuMarkup());
  for (const tx of results) {
    const text = `<b>💸 ${escapeTg(tx.ref)}</b>\n${escapeTg(tx.user_name)} (${escapeTg(tx.member_code)})\n${escapeTg(tx.method.toUpperCase())} · ${escapeTg(tx.phone)}\nNet : <b>${formatFcfa(tx.net_amount_fcfa)}</b> (brut ${formatFcfa(tx.amount_fcfa)})`;
    await sendMsg(env, chatId, text, {
      inline_keyboard: [[
        { text: '✅ Payé', callback_data: `wd:approve:${tx.id}` },
        { text: '❌ Refuser & rembourser', callback_data: `wd:reject:${tx.id}` },
      ]],
    });
  }
}

async function showDeposits(env, chatId) {
  const { results } = await env.DB.prepare(
    `SELECT tx.*, u.member_code, u.name AS user_name FROM transactions tx JOIN users u ON u.id = tx.user_id WHERE tx.type='deposit' AND tx.status='pending' ORDER BY tx.id ASC LIMIT 10`
  ).all();
  if (!results?.length) return sendMsg(env, chatId, '✅ Aucun dépôt en attente.', mainMenuMarkup());
  for (const tx of results) {
    const text = `<b>⬆️ ${escapeTg(tx.ref)}</b>\n${escapeTg(tx.user_name)} (${escapeTg(tx.member_code)})\n${escapeTg(tx.method.toUpperCase())} · ${escapeTg(tx.phone)}\nClasse <b>${String(tx.target_class || 2).padStart(2, '0')}</b> · <b>${formatFcfa(tx.amount_fcfa)}</b>`;
    await sendMsg(env, chatId, text, {
      inline_keyboard: [[
        { text: '✅ Valider classe', callback_data: `dep:approve:${tx.id}` },
        { text: '❌ Refuser', callback_data: `dep:reject:${tx.id}` },
      ]],
    });
  }
}

async function showConfig(env, chatId, messageId = null) {
  const s = await getAllSettings(env);
  const maint = s.maintenance_mode === '1';
  const text =
    `<b>⚙️ Configuration Kredo.</b>\n\n` +
    `• Maintenance : <b>${maint ? 'ON 🔴' : 'OFF 🟢'}</b>\n` +
    `• Frais retrait : <b>${escapeTg(s.withdraw_fee_pct || '5')} %</b>\n` +
    `• Anti-fraude : <b>${escapeTg(s.anti_fraud_seconds || '12')} s</b>\n` +
    `• Orange : <code>${escapeTg(s.orange_number || '')}</code>\n` +
    `• Wave : <code>${escapeTg(s.wave_number || '')}</code>\n` +
    `• IA : <code>${escapeTg(s.ai_model || '@cf/meta/llama-3.2-3b-instruct')}</code>`;
  await editOrSend(env, chatId, messageId, text, {
    inline_keyboard: [
      [{ text: maint ? '🟢 Désactiver maintenance' : '🔴 Activer maintenance', callback_data: 'cfg:toggle_maint' }],
      [{ text: '↩️ Menu', callback_data: 'menu:home' }],
    ],
  });
}

async function handleNewPostWizard(env, chatId, msg) {
  const st = await getBotState(env, chatId);
  if (!st || st.flow !== 'newpost') return false;
  const text = String(msg.text || '').trim();
  const data = { ...(st.payload || {}) };
  if (text === '/cancel') {
    await clearBotState(env, chatId);
    await sendMsg(env, chatId, 'Création annulée.', mainMenuMarkup());
    return true;
  }
  if (st.step === 'title') {
    data.title = text.slice(0, 120);
    await setBotState(env, chatId, 'newpost', 'author', data);
    await sendMsg(env, chatId, "2/8 — Nom de l'éditeur (ex: <code>Studio Kredo.</code>) ?");
    return true;
  }
  if (st.step === 'author') {
    data.author = (text || 'Maison Kredo.').slice(0, 60);
    data.initials = data.author.charAt(0).toUpperCase() || 'K';
    await setBotState(env, chatId, 'newpost', 'cat', data);
    await sendMsg(env, chatId, '3/8 — Catégorie :', {
      inline_keyboard: [
        [{ text: 'Canal', callback_data: 'npcat:canal' }, { text: 'Vidéo', callback_data: 'npcat:video' }],
        [{ text: 'Article / Web', callback_data: 'npcat:web' }, { text: 'VIP', callback_data: 'npcat:vip' }],
      ],
    });
    return true;
  }
  if (st.step === 'description') {
    data.description = text.slice(0, 400);
    await setBotState(env, chatId, 'newpost', 'proof_label', data);
    await sendMsg(env, chatId, '5/8 — Preuve texte demandée ?');
    return true;
  }
  if (st.step === 'proof_label') {
    data.proof_label = text.slice(0, 120);
    await setBotState(env, chatId, 'newpost', 'link', data);
    await sendMsg(env, chatId, '6/8 — Lien cible (<code>https://...</code>) :');
    return true;
  }
  if (st.step === 'link') {
    const clean = sanitizeUrl(text);
    if (!clean) return sendMsg(env, chatId, 'Lien invalide (doit commencer par https://).'), true;
    data.link = clean;
    await setBotState(env, chatId, 'newpost', 'photo_url', data);
    await sendMsg(env, chatId, "7/8 — URL HTTPS de l'image (ou tape <code>skip</code>) :");
    return true;
  }
  if (st.step === 'photo_url') {
    data.photo_url = text.toLowerCase() === 'skip' ? 'https://images.unsplash.com/photo-1557804506-669a67965ba0?auto=format&fit=crop&w=900&q=80' : (sanitizeUrl(text) || 'https://images.unsplash.com/photo-1557804506-669a67965ba0?auto=format&fit=crop&w=900&q=80');
    await setBotState(env, chatId, 'newpost', 'reward', data);
    await sendMsg(env, chatId, '8/8 — Récompense (FCFA) et places (ex: <code>300 40</code>) :');
    return true;
  }
  if (st.step === 'reward') {
    const [rStr, sStr] = text.split(/\s+/);
    const reward = Math.max(50, Math.floor(Number(rStr || 0)));
    const spots = Math.max(1, Math.floor(Number(sStr || 30)));
    if (!reward) return sendMsg(env, chatId, 'Exemple : <code>300 40</code>'), true;
    const cat = CAT_TAGS[data.cat] ? data.cat : 'web';
    const ins = await env.DB.prepare(
      `INSERT INTO posts (cat, tag, author, initials, duration, title, description, link, proof_label, photo_url, reward_fcfa, spots_left, spots_total, likes_count, min_class, status)
       VALUES (?, ?, ?, ?, '~30s', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 'active')`
    ).bind(cat, CAT_TAGS[cat], data.author, data.initials, data.title, data.description, data.link, data.proof_label, data.photo_url, reward, spots, spots).run();
    await clearBotState(env, chatId);
    await logAdmin(env, chatId, 'new_post', `post#${ins.meta.last_row_id}`, `${data.title} (${reward})`);
    await sendMsg(env, chatId, `✅ <b>Annonce #${ins.meta.last_row_id} publiée !</b>\n${escapeTg(data.title)} — ${formatFcfa(reward)} (${spots} places)`, mainMenuMarkup());
    return true;
  }
  await clearBotState(env, chatId);
  return false;
}

export async function handleTelegram(update, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.ADMIN_CHAT_ID) return;
  const adminId = String(env.ADMIN_CHAT_ID).trim();

  if (update.callback_query) {
    const cq = update.callback_query;
    if (String(cq.from?.id || '') !== adminId) return;
    const chatId = String(cq.message?.chat?.id || cq.from?.id);
    const messageId = cq.message?.message_id;
    const data = String(cq.data || '');
    await tgCall(env, 'answerCallbackQuery', { callback_query_id: cq.id });

    if (data === 'menu:home') return editOrSend(env, chatId, messageId, '<b>🏛 Centre de contrôle Kredo.</b>', mainMenuMarkup());
    if (data === 'menu:stats') return showStats(env, chatId, messageId);
    if (data === 'menu:posts') return showPosts(env, chatId);
    if (data === 'menu:pending') return showPendingTask(env, chatId, messageId);
    if (data === 'menu:withdraws') return showWithdraws(env, chatId);
    if (data === 'menu:deposits') return showDeposits(env, chatId);
    if (data === 'menu:config') return showConfig(env, chatId, messageId);
    if (data === 'menu:newpost') {
      await setBotState(env, chatId, 'newpost', 'title', {});
      return sendMsg(env, chatId, '<b>📝 Nouvelle annonce</b> (<code>/cancel</code> pour annuler)\n\n1/8 — Titre de la mission :');
    }
    if (data === 'menu:logs') {
      const { results } = await env.DB.prepare('SELECT action, target, details FROM admin_logs ORDER BY id DESC LIMIT 10').all();
      const lines = (results || []).map((l) => `• <b>${escapeTg(l.action)}</b> ${escapeTg(l.target)} — ${escapeTg(l.details)}`);
      return editOrSend(env, chatId, messageId, lines.length ? `<b>📜 Logs</b>\n\n${lines.join('\n')}` : 'Aucun log.', mainMenuMarkup());
    }
    if (data.startsWith('npcat:')) {
      const st = await getBotState(env, chatId);
      if (st?.flow === 'newpost') {
        await setBotState(env, chatId, 'newpost', 'description', { ...st.payload, cat: data.split(':')[1] });
        return sendMsg(env, chatId, '4/8 — Envoie la <b>description</b> :');
      }
    }
    if (data.startsWith('post:toggle:')) {
      const id = Number(data.split(':')[2]);
      const p = await env.DB.prepare('SELECT status FROM posts WHERE id = ?').bind(id).first();
      if (p) {
        const next = p.status === 'active' ? 'paused' : 'active';
        await env.DB.prepare("UPDATE posts SET status = ?, updated_at = datetime('now') WHERE id = ?").bind(next, id).run();
        await logAdmin(env, adminId, 'toggle_post', `post#${id}`, next);
        return editOrSend(env, chatId, messageId, `Annonce #${id} → <b>${next}</b>.`);
      }
    }
    if (data.startsWith('post:addspots:')) {
      const id = Number(data.split(':')[2]);
      await env.DB.prepare('UPDATE posts SET spots_left = spots_left + 5, spots_total = spots_total + 5 WHERE id = ?').bind(id).run();
      await logAdmin(env, adminId, 'add_spots', `post#${id}`, '+5');
      return editOrSend(env, chatId, messageId, `✅ +5 places sur #${id}.`);
    }
    if (data.startsWith('post:del:')) {
      const id = Number(data.split(':')[2]);
      await env.DB.prepare("UPDATE posts SET status = 'deleted' WHERE id = ?").bind(id).run();
      await logAdmin(env, adminId, 'delete_post', `post#${id}`, 'deleted');
      return editOrSend(env, chatId, messageId, `🗑 Annonce #${id} supprimée.`);
    }
    if (data.startsWith('task:approve:')) {
      const msg = await approveTask(env, adminId, Number(data.split(':')[2]));
      await editOrSend(env, chatId, messageId, msg);
      return showPendingTask(env, chatId);
    }
    if (data.startsWith('task:reject:')) {
      const msg = await rejectTask(env, adminId, Number(data.split(':')[2]));
      await editOrSend(env, chatId, messageId, msg);
      return showPendingTask(env, chatId);
    }
    if (data.startsWith('wd:approve:')) {
      const id = Number(data.split(':')[2]);
      await env.DB.prepare("UPDATE transactions SET status = 'approved', updated_at = datetime('now') WHERE id = ? AND status = 'pending'").bind(id).run();
      await logAdmin(env, adminId, 'approve_withdraw', `tx#${id}`, 'paid');
      return editOrSend(env, chatId, messageId, `✅ Retrait #${id} marqué payé.`);
    }
    if (data.startsWith('wd:reject:')) {
      const id = Number(data.split(':')[2]);
      const tx = await env.DB.prepare("SELECT * FROM transactions WHERE id = ? AND type='withdraw' AND status='pending'").bind(id).first();
      if (tx) {
        await env.DB.prepare("UPDATE transactions SET status = 'rejected', updated_at = datetime('now') WHERE id = ?").bind(id).run();
        await env.DB.prepare('UPDATE users SET balance_fcfa = balance_fcfa + ? WHERE id = ?').bind(tx.amount_fcfa, tx.user_id).run();
        await env.DB.prepare('INSERT INTO ledger (user_id, label, amount_fcfa, ref) VALUES (?, ?, ?, ?)').bind(tx.user_id, 'Remboursement retrait refusé', tx.amount_fcfa, tx.ref).run();
        await logAdmin(env, adminId, 'reject_withdraw', `tx#${id}`, `refund ${tx.amount_fcfa}`);
        return editOrSend(env, chatId, messageId, `❌ Retrait #${id} refusé & remboursé.`);
      }
    }
    if (data.startsWith('dep:approve:')) {
      const id = Number(data.split(':')[2]);
      const tx = await env.DB.prepare("SELECT * FROM transactions WHERE id = ? AND type='deposit' AND status='pending'").bind(id).first();
      if (tx) {
        const target = Math.max(2, Math.min(10, Number(tx.target_class || 2)));
        await env.DB.prepare("UPDATE transactions SET status = 'approved', updated_at = datetime('now') WHERE id = ?").bind(id).run();
        await env.DB.prepare("UPDATE users SET class_level = ?, updated_at = datetime('now') WHERE id = ?").bind(target, tx.user_id).run();
        await env.DB.prepare('INSERT INTO ledger (user_id, label, amount_fcfa, ref) VALUES (?, ?, ?, ?)').bind(tx.user_id, `Passage Classe ${String(target).padStart(2, '0')}`, tx.amount_fcfa, tx.ref).run();
        await logAdmin(env, adminId, 'approve_deposit', `tx#${id}`, `class ${target}`);
        return editOrSend(env, chatId, messageId, `✅ Dépôt #${id} validé — Classe ${String(target).padStart(2, '0')}.`);
      }
    }
    if (data.startsWith('dep:reject:')) {
      const id = Number(data.split(':')[2]);
      await env.DB.prepare("UPDATE transactions SET status = 'rejected', updated_at = datetime('now') WHERE id = ? AND status = 'pending'").bind(id).run();
      await logAdmin(env, adminId, 'reject_deposit', `tx#${id}`, 'rejected');
      return editOrSend(env, chatId, messageId, `❌ Dépôt #${id} refusé.`);
    }
    if (data === 'cfg:toggle_maint') {
      const s = await getAllSettings(env);
      const next = s.maintenance_mode === '1' ? '0' : '1';
      await setSetting(env, 'maintenance_mode', next);
      await logAdmin(env, adminId, 'toggle_maintenance', 'settings', next);
      return showConfig(env, chatId, messageId);
    }
    return;
  }

  const msg = update.message;
  if (!msg || String(msg.from?.id || '') !== adminId) return;
  const chatId = String(msg.chat?.id);
  const text = String(msg.text || '').trim();
  const [cmdRaw, ...args] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase().split('@')[0];

  if (!cmd.startsWith('/') || cmd === '/cancel') {
    if (await handleNewPostWizard(env, chatId, msg)) return;
  }

  if (cmd === '/start' || cmd === '/menu') return sendMsg(env, chatId, '<b>🏛 Centre de contrôle Kredo.</b>', mainMenuMarkup());
  if (cmd === '/stats') return showStats(env, chatId);
  if (cmd === '/newpost') {
    await setBotState(env, chatId, 'newpost', 'title', {});
    return sendMsg(env, chatId, '<b>📝 Nouvelle annonce</b> (<code>/cancel</code> pour annuler)\n\n1/8 — Titre :');
  }
  if (cmd === '/posts') return showPosts(env, chatId);
  if (cmd === '/pending') return showPendingTask(env, chatId);
  if (cmd === '/withdraws') return showWithdraws(env, chatId);
  if (cmd === '/deposits') return showDeposits(env, chatId);
  if (cmd === '/config') return showConfig(env, chatId);
  if (cmd === '/approve' && args[0]) return sendMsg(env, chatId, await approveTask(env, adminId, Number(args[0])));
  if (cmd === '/reject' && args[0]) return sendMsg(env, chatId, await rejectTask(env, adminId, Number(args[0]), args.slice(1).join(' ') || 'Preuve non conforme'));
  if (cmd === '/delpost' && args[0]) {
    await env.DB.prepare("UPDATE posts SET status = 'deleted' WHERE id = ?").bind(Number(args[0])).run();
    return sendMsg(env, chatId, `🗑 Annonce #${args[0]} supprimée.`);
  }
  if (cmd === '/setnumbers' && args.length >= 2) {
    await setSetting(env, 'orange_number', args[0]);
    await setSetting(env, 'wave_number', args[1]);
    await logAdmin(env, adminId, 'set_numbers', 'kredopay', `${args[0]} / ${args[1]}`);
    return sendMsg(env, chatId, `✅ Numéros mis à jour :\nOrange : <code>${escapeTg(args[0])}</code>\nWave : <code>${escapeTg(args[1])}</code>`);
  }
  if (cmd === '/user' && args[0]) {
    const u = await findUser(env, args[0]);
    if (!u) return sendMsg(env, chatId, 'Membre introuvable.');
    return sendMsg(env, chatId, `<b>👤 ${escapeTg(u.name)}</b> (${escapeTg(u.member_code)})\nTél : <code>${escapeTg(u.phone || '-')}</code>\nClasse : <b>${String(u.class_level).padStart(2, '0')}</b>\nSolde : <b>${formatFcfa(u.balance_fcfa)}</b>\nStatut : <b>${escapeTg(u.status)}</b>`);
  }
  if (cmd === '/setclass' && args.length >= 2) {
    const u = await findUser(env, args[0]);
    const lvl = Math.max(1, Math.min(10, Math.floor(Number(args[1]))));
    if (!u) return sendMsg(env, chatId, 'Membre introuvable.');
    await env.DB.prepare("UPDATE users SET class_level = ?, updated_at = datetime('now') WHERE id = ?").bind(lvl, u.id).run();
    await logAdmin(env, adminId, 'set_class', u.member_code, `class ${lvl}`);
    return sendMsg(env, chatId, `✅ ${escapeTg(u.member_code)} → Classe ${String(lvl).padStart(2, '0')}.`);
  }
  if (cmd === '/balance' && args.length >= 2) {
    const u = await findUser(env, args[0]);
    const delta = Math.round(Number(args[1]));
    if (!u || !Number.isFinite(delta)) return sendMsg(env, chatId, 'Usage : <code>/balance KRD-1234 +500</code>');
    await env.DB.prepare("UPDATE users SET balance_fcfa = MAX(0, balance_fcfa + ?), updated_at = datetime('now') WHERE id = ?").bind(delta, u.id).run();
    await env.DB.prepare('INSERT INTO ledger (user_id, label, amount_fcfa, ref) VALUES (?, ?, ?, ?)').bind(u.id, 'Ajustement admin', delta, 'ADM').run();
    await logAdmin(env, adminId, 'adjust_balance', u.member_code, `${delta}`);
    return sendMsg(env, chatId, `✅ Solde ${escapeTg(u.member_code)} ajusté (${delta >= 0 ? '+' : ''}${formatFcfa(delta)}).`);
  }
  if ((cmd === '/ban' || cmd === '/unban') && args[0]) {
    const u = await findUser(env, args[0]);
    if (!u) return sendMsg(env, chatId, 'Membre introuvable.');
    const next = cmd === '/ban' ? 'banned' : 'active';
    await env.DB.prepare("UPDATE users SET status = ?, updated_at = datetime('now') WHERE id = ?").bind(next, u.id).run();
    await logAdmin(env, adminId, cmd.slice(1), u.member_code, next);
    return sendMsg(env, chatId, `${next === 'banned' ? '🚫' : '✅'} ${escapeTg(u.member_code)} → ${next}.`);
  }
  if (cmd === '/broadcast' && args.length) {
    const { results } = await env.DB.prepare("SELECT telegram_id FROM users WHERE status='active' AND telegram_id IS NOT NULL").all();
    let sent = 0;
    for (const r of results || []) {
      const resp = await sendMsg(env, r.telegram_id, `<b>📢 Annonce Kredo.</b>\n\n${escapeTg(args.join(' '))}`);
      if (resp?.ok) sent++;
    }
    return sendMsg(env, chatId, `📢 Envoyé à <b>${sent}</b> membre(s).`);
  }
  if (cmd === '/logs') {
    const { results } = await env.DB.prepare('SELECT action, target, details FROM admin_logs ORDER BY id DESC LIMIT 10').all();
    const lines = (results || []).map((l) => `• <b>${escapeTg(l.action)}</b> ${escapeTg(l.target)} — ${escapeTg(l.details)}`);
    return sendMsg(env, chatId, lines.length ? `<b>📜 Logs</b>\n\n${lines.join('\n')}` : 'Aucun log.');
  }
  return sendMsg(env, chatId, 'Envoie <code>/menu</code> pour ouvrir le centre de contrôle.');
}

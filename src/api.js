import { json } from './index.js';

function makeToken(length = 32) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function makeMemberCode() {
  const bytes = new Uint8Array(2);
  crypto.getRandomValues(bytes);
  const num = 1000 + (((bytes[0] << 8) | bytes[1]) % 9000);
  return `KRD-${num}`;
}

function makeRef(prefix = 'KP') {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${prefix}-${hex}`;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function getSetting(env, key, fallback = '') {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : fallback;
}

async function getAllSettings(env) {
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const r of results || []) map[r.key] = r.value;
  return map;
}

function sanitizeUrl(url) {
  const raw = String(url || '').trim();
  return raw.startsWith('https://') || raw.startsWith('http://') ? raw : '';
}

async function getAuthUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return null;

  const user = await env.DB.prepare(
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

  if (!user || user.status === 'banned') return null;
  return { user, token };
}

export async function handleApi(request, env, url) {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === 'GET' && path === '/api/classes') {
    const { results } = await env.DB.prepare('SELECT * FROM classes ORDER BY level ASC').all();
    return json({ ok: true, classes: results || [] });
  }

  if (method === 'GET' && path === '/api/settings/public') {
    const s = await getAllSettings(env);
    return json({
      ok: true,
      withdrawFeePct: Number(s.withdraw_fee_pct || 5),
      antiFraudSeconds: Number(s.anti_fraud_seconds || 12),
      orangeNumber: s.orange_number || '+226 07 00 00 00',
      waveNumber: s.wave_number || '+226 05 00 00 00',
      maintenanceMode: s.maintenance_mode === '1',
    });
  }

  const maintenance = (await getSetting(env, 'maintenance_mode', '0')) === '1';
  if (maintenance && !path.startsWith('/api/auth/')) {
    return json({ ok: false, error: 'Kredo. est temporairement en maintenance.' }, 503);
  }

  if (method === 'POST' && path === '/api/auth/register') {
    const body = await request.json().catch(() => ({}));
    const name = String(body.name || '').trim().slice(0, 60);
    const phone = String(body.phone || '').trim().slice(0, 30);
    const password = String(body.password || '');
    const referredBy = String(body.referredBy || '').trim().slice(0, 20) || null;

    if (!name || !phone || password.length < 4) {
      return json({ ok: false, error: 'Nom, téléphone et mot de passe (4 caractères min.) requis.' }, 400);
    }

    const exists = await env.DB.prepare('SELECT id FROM users WHERE phone = ?').bind(phone).first();
    if (exists) return json({ ok: false, error: 'Ce numéro est déjà inscrit.' }, 409);

    const passwordHash = await sha256(`kredo_salt_v1:${password}`);
    const memberCode = makeMemberCode();

    const ins = await env.DB.prepare(
      `INSERT INTO users (member_code, name, phone, password_hash, class_level, referred_by, charte_accepted)
       VALUES (?, ?, ?, ?, 1, ?, ?)`
    )
      .bind(memberCode, name, phone, passwordHash, referredBy, body.charteAccepted ? 1 : 0)
      .run();

    const token = makeToken();
    await env.DB.prepare(
      "INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+30 days'))"
    )
      .bind(token, ins.meta.last_row_id)
      .run();

    return json({ ok: true, token, memberCode });
  }

  if (method === 'POST' && path === '/api/auth/login') {
    const body = await request.json().catch(() => ({}));
    const phone = String(body.phone || '').trim();
    const password = String(body.password || '');
    if (!phone || !password) return json({ ok: false, error: 'Téléphone et mot de passe requis.' }, 400);

    const passwordHash = await sha256(`kredo_salt_v1:${password}`);
    const user = await env.DB.prepare(
      'SELECT id, member_code, status FROM users WHERE phone = ? AND password_hash = ?'
    )
      .bind(phone, passwordHash)
      .first();

    if (!user) return json({ ok: false, error: 'Identifiants incorrects.' }, 401);
    if (user.status === 'banned') return json({ ok: false, error: 'Ce compte est suspendu.' }, 403);

    const token = makeToken();
    await env.DB.prepare(
      "INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+30 days'))"
    )
      .bind(token, user.id)
      .run();

    return json({ ok: true, token, memberCode: user.member_code });
  }

  const auth = await getAuthUser(request, env);

  if (method === 'GET' && path === '/api/feed') {
    const cat = url.searchParams.get('cat') || 'all';
    const userId = auth?.user?.id || null;

    if (userId) {
      const sql =
        cat && cat !== 'all' && cat !== 'saved'
          ? `SELECT p.*, COALESCE(pi.liked, 0) AS liked, COALESCE(pi.saved, 0) AS saved
             FROM posts p
             LEFT JOIN post_interactions pi ON pi.post_id = p.id AND pi.user_id = ?
             WHERE p.status = 'active' AND p.cat = ? AND COALESCE(pi.dismissed, 0) = 0
             ORDER BY p.created_at DESC`
          : `SELECT p.*, COALESCE(pi.liked, 0) AS liked, COALESCE(pi.saved, 0) AS saved
             FROM posts p
             LEFT JOIN post_interactions pi ON pi.post_id = p.id AND pi.user_id = ?
             WHERE p.status = 'active' AND COALESCE(pi.dismissed, 0) = 0
               ${cat === 'saved' ? 'AND COALESCE(pi.saved, 0) = 1' : ''}
             ORDER BY p.created_at DESC`;
      const res =
        cat && cat !== 'all' && cat !== 'saved'
          ? await env.DB.prepare(sql).bind(userId, cat).all()
          : await env.DB.prepare(sql).bind(userId).all();
      return json({ ok: true, posts: res.results || [] });
    }

    const sql =
      cat && cat !== 'all' && cat !== 'saved'
        ? "SELECT *, 0 AS liked, 0 AS saved FROM posts WHERE status = 'active' AND cat = ? ORDER BY created_at DESC"
        : "SELECT *, 0 AS liked, 0 AS saved FROM posts WHERE status = 'active' ORDER BY created_at DESC";
    const res =
      cat && cat !== 'all' && cat !== 'saved'
        ? await env.DB.prepare(sql).bind(cat).all()
        : await env.DB.prepare(sql).all();
    return json({ ok: true, posts: res.results || [] });
  }

  if (!auth) return json({ ok: false, error: 'Authentification requise.' }, 401);
  const user = auth.user;

  if (method === 'GET' && path === '/api/me') {
    return json({ ok: true, user });
  }

  if (method === 'POST' && path === '/api/auth/logout') {
    await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(auth.token).run();
    return json({ ok: true });
  }

  const interactMatch = path.match(/^\/api\/posts\/(\d+)\/interact$/);
  if (method === 'POST' && interactMatch) {
    const postId = Number(interactMatch[1]);
    const body = await request.json().catch(() => ({}));
    const action = String(body.action || '');
    if (!['like', 'save', 'dismiss'].includes(action)) {
      return json({ ok: false, error: 'Action invalide.' }, 400);
    }

    const existing = await env.DB.prepare(
      'SELECT liked, saved, dismissed FROM post_interactions WHERE user_id = ? AND post_id = ?'
    )
      .bind(user.id, postId)
      .first();

    let liked = existing ? existing.liked : 0;
    let saved = existing ? existing.saved : 0;
    let dismissed = existing ? existing.dismissed : 0;

    if (action === 'like') {
      liked = liked ? 0 : 1;
      await env.DB.prepare('UPDATE posts SET likes_count = MAX(0, likes_count + ?) WHERE id = ?')
        .bind(liked ? 1 : -1, postId)
        .run();
    } else if (action === 'save') {
      saved = saved ? 0 : 1;
    } else if (action === 'dismiss') {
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

  const acceptMatch = path.match(/^\/api\/posts\/(\d+)\/accept$/);
  if (method === 'POST' && acceptMatch) {
    const postId = Number(acceptMatch[1]);
    const post = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND status = 'active'").bind(postId).first();
    if (!post) return json({ ok: false, error: 'Publication introuvable.' }, 404);
    if (post.spots_left <= 0) return json({ ok: false, error: 'Plus de places disponibles.' }, 409);

    const dup = await env.DB.prepare(
      "SELECT id FROM task_submissions WHERE user_id = ? AND post_id = ? AND status IN ('progress','review','approved')"
    )
      .bind(user.id, postId)
      .first();
    if (dup) return json({ ok: false, error: 'Mission déjà réservée.' }, 409);

    const ins = await env.DB.prepare(
      `INSERT INTO task_submissions (user_id, post_id, title, reward_fcfa, link, proof_label, status)
       VALUES (?, ?, ?, ?, ?, ?, 'progress')`
    )
      .bind(user.id, post.id, post.title, post.reward_fcfa, sanitizeUrl(post.link), post.proof_label)
      .run();

    await env.DB.prepare('UPDATE posts SET spots_left = MAX(0, spots_left - 1) WHERE id = ?').bind(post.id).run();
    return json({ ok: true, taskId: ins.meta.last_row_id });
  }

  if (method === 'GET' && path === '/api/tasks') {
    const { results } = await env.DB.prepare(
      'SELECT * FROM task_submissions WHERE user_id = ? ORDER BY id DESC LIMIT 100'
    )
      .bind(user.id)
      .all();
    return json({ ok: true, tasks: results || [] });
  }

  const submitMatch = path.match(/^\/api\/tasks\/(\d+)\/submit$/);
  if (method === 'POST' && submitMatch) {
    const taskId = Number(submitMatch[1]);
    const body = await request.json().catch(() => ({}));
    const proofText = String(body.proofText || '').trim().slice(0, 300);
    if (proofText.length < 2) return json({ ok: false, error: 'Preuve texte requise.' }, 400);

    const task = await env.DB.prepare(
      "SELECT * FROM task_submissions WHERE id = ? AND user_id = ? AND status = 'progress'"
    )
      .bind(taskId, user.id)
      .first();
    if (!task) return json({ ok: false, error: 'Tâche introuvable.' }, 404);

    const requiredSec = Number(await getSetting(env, 'anti_fraud_seconds', '12'));
    const startedMs = Date.parse(`${task.started_at}Z`);
    const elapsedSec = Number.isFinite(startedMs) ? (Date.now() - startedMs) / 1000 : requiredSec;
    if (elapsedSec < requiredSec) {
      return json({ ok: false, error: `Patientez encore ${Math.ceil(requiredSec - elapsedSec)} s.` }, 429);
    }

    await env.DB.prepare(
      "UPDATE task_submissions SET proof_text = ?, status = 'review', submitted_at = datetime('now') WHERE id = ? AND user_id = ?"
    )
      .bind(proofText, taskId, user.id)
      .run();
    return json({ ok: true, status: 'review' });
  }

  if (method === 'GET' && path === '/api/ledger') {
    const { results } = await env.DB.prepare('SELECT * FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 100')
      .bind(user.id)
      .all();
    return json({ ok: true, ledger: results || [] });
  }

  if (method === 'POST' && path === '/api/kredopay/deposit') {
    const body = await request.json().catch(() => ({}));
    const methodPay = String(body.method || 'orange');
    const phone = String(body.phone || '').trim().slice(0, 30);
    const targetClass = Number(body.targetClass || 0);
    if (!['orange', 'wave'].includes(methodPay)) return json({ ok: false, error: 'Méthode invalide.' }, 400);
    if (!phone) return json({ ok: false, error: 'Numéro requis.' }, 400);
    if (targetClass < 2 || targetClass > 10) return json({ ok: false, error: 'Dépôts dès la Classe 02.' }, 400);

    const cls = await env.DB.prepare('SELECT * FROM classes WHERE level = ?').bind(targetClass).first();
    if (!cls) return json({ ok: false, error: 'Classe introuvable.' }, 404);

    const ref = makeRef('DEP');
    const payNumber = await getSetting(
      env,
      methodPay === 'wave' ? 'wave_number' : 'orange_number',
      methodPay === 'wave' ? '+226 05 00 00 00' : '+226 07 00 00 00'
    );

    await env.DB.prepare(
      `INSERT INTO transactions (ref, user_id, type, method, phone, amount_fcfa, fee_fcfa, net_amount_fcfa, target_class, status, session_expires_at)
       VALUES (?, ?, 'deposit', ?, ?, ?, 0, ?, ?, 'pending', datetime('now', '+10 minutes'))`
    )
      .bind(ref, user.id, methodPay, phone, cls.price_fcfa, cls.price_fcfa, cls.level)
      .run();

    return json({ ok: true, ref, method: methodPay, payNumber, amountFcfa: cls.price_fcfa, targetClass: cls.level });
  }

  if (method === 'POST' && path === '/api/kredopay/withdraw') {
    const body = await request.json().catch(() => ({}));
    const methodPay = String(body.method || 'orange');
    const phone = String(body.phone || '').trim().slice(0, 30);
    const amountFcfa = Math.floor(Number(body.amountFcfa || 0));
    if (!['orange', 'wave'].includes(methodPay)) return json({ ok: false, error: 'Méthode invalide.' }, 400);
    if (!phone) return json({ ok: false, error: 'Numéro requis.' }, 400);
    if (amountFcfa < user.min_withdraw_fcfa) {
      return json({ ok: false, error: `Minimum : ${user.min_withdraw_fcfa.toLocaleString('fr-FR')} FCFA.` }, 400);
    }

    const upd = await env.DB.prepare(
      "UPDATE users SET balance_fcfa = balance_fcfa - ?, updated_at = datetime('now') WHERE id = ? AND balance_fcfa >= ?"
    )
      .bind(amountFcfa, user.id, amountFcfa)
      .run();
    if (!upd.meta.changes) return json({ ok: false, error: 'Solde insuffisant.' }, 400);

    const feePct = Number(await getSetting(env, 'withdraw_fee_pct', '5'));
    const feeFcfa = Math.round((amountFcfa * feePct) / 100);
    const netFcfa = Math.max(0, amountFcfa - feeFcfa);
    const ref = makeRef('RET');

    await env.DB.prepare(
      `INSERT INTO transactions (ref, user_id, type, method, phone, amount_fcfa, fee_fcfa, net_amount_fcfa, status)
       VALUES (?, ?, 'withdraw', ?, ?, ?, ?, ?, 'pending')`
    )
      .bind(ref, user.id, methodPay, phone, amountFcfa, feeFcfa, netFcfa)
      .run();

    await env.DB.prepare('INSERT INTO ledger (user_id, label, amount_fcfa, ref) VALUES (?, ?, ?, ?)')
      .bind(user.id, `Demande de retrait (${methodPay.toUpperCase()})`, -amountFcfa, ref)
      .run();

    return json({ ok: true, ref, amountFcfa, feeFcfa, netFcfa, status: 'pending' });
  }

  return json({ ok: false, error: 'Route API introuvable.' }, 404);
}

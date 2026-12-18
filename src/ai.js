import { json } from './index.js';

const DEFAULT_MODEL = '@cf/meta/llama-3.2-3b-instruct';

const KREDO_SYSTEM_PROMPT = `Tu es Kredo IA, l'assistant officiel, discret et courtois de Kredo., un club privé de micro-missions digitales.
Style : réponds toujours en français, en 2 à 4 phrases maximum, clair, rassurant et professionnel.
Faits officiels Kredo. :
- 10 classes : 01 Initié (gratuit, 10–15 tâches/j, 200–500 FCFA, maintien 5/j), 02 Aspirant (2 500 FCFA), 03 Confirmé (7 500 FCFA), 04 Distingué (15 000 FCFA), 05 Prestige (30 000 FCFA), 06 Élite (60 000 FCFA), 07 Ambassadeur (120 000 FCFA), 08 Souverain (250 000 FCFA), 09 Impérial (500 000 FCFA), 10 Kredo Noir (1 000 000 FCFA).
- Les dépôts et mises à niveau débutent à la Classe 02 Aspirant.
- Kredo Pay génère des sessions sécurisées éphémères de 10 minutes via Orange Money et Wave.
- Retraits : minimum 10 000 FCFA (Classes 01–04), 25 000 FCFA (Classes 05–07), 50 000 FCFA (Classes 08–10). Frais fixes : 5 %.
- Preuve anti-fraude : dans Tâches, patienter 12 secondes puis saisir une preuve texte légère.
- Le solde encaissé réel apparaît dans Compte ; les gains attendus sont dans Tâches.
Sécurité : ne promets jamais de gain garanti, ne demande jamais de mot de passe ni de code PIN Orange Money / Wave, et n'invente aucune règle absente de ces directives. Si la question sort de Kredo., redirige poliment vers la Conciergerie (onglet Services).`;

function localFallbackReply(question) {
  const s = String(question || '').toLowerCase();
  if (s.includes('classe') || s.includes('niveau') || s.includes('rang')) {
    return 'Kredo. propose 10 classes (01 Initié jusqu’à 10 Kredo Noir). Les mises à niveau débutent à la Classe 02 Aspirant (2 500 FCFA).';
  }
  if (s.includes('pay') || s.includes('orange') || s.includes('wave')) {
    return 'Kredo Pay génère des sessions sécurisées de 10 minutes via Orange Money et Wave.';
  }
  if (s.includes('retrait') || s.includes('frais') || s.includes('solde')) {
    return 'Retrait minimal : 10 000 FCFA (01–04), 25 000 FCFA (05–07) et 50 000 FCFA (08–10), avec 5 % de frais fixes.';
  }
  if (s.includes('preuve') || s.includes('12') || s.includes('tâche')) {
    return 'Dans Tâches, attendez la fin du minuteur anti-fraude (12 secondes) puis saisissez votre preuve texte légère.';
  }
  return 'Consultez Annonces pour vos missions, Tâches pour vos gains en cours et Compte pour votre solde encaissé.';
}

export async function handleAi(request, env) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'JSON invalide' }, 400);
  }

  const incoming = Array.isArray(body.messages) ? body.messages : [];
  const lastMsg =
    typeof body.question === 'string'
      ? body.question.trim()
      : incoming.length
        ? String(incoming[incoming.length - 1]?.content || '').trim()
        : '';

  if (!lastMsg) {
    return json({ ok: false, error: 'Message vide' }, 400);
  }

  let model = DEFAULT_MODEL;
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'ai_model'").first();
    if (row?.value) model = row.value;
  } catch {
    // utilise le modèle par défaut
  }

  const memberContext =
    typeof body.memberContext === 'string' && body.memberContext.trim()
      ? `\n\n${body.memberContext.trim().slice(0, 600)}`
      : '';

  const history = incoming.length
    ? incoming.slice(-8).map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || '').slice(0, 800),
      }))
    : [{ role: 'user', content: lastMsg.slice(0, 800) }];

  if (!env.AI) {
    return json({ ok: true, mode: 'local', reply: localFallbackReply(lastMsg) });
  }

  try {
    const result = await env.AI.run(model, {
      messages: [{ role: 'system', content: KREDO_SYSTEM_PROMPT + memberContext }, ...history],
      max_tokens: 260,
      temperature: 0.4,
    });
    const reply = String(result?.response || '').trim() || localFallbackReply(lastMsg);
    return json({ ok: true, mode: 'ai', model, reply });
  } catch (err) {
    return json({ ok: true, mode: 'fallback', reply: localFallbackReply(lastMsg) });
  }
    }

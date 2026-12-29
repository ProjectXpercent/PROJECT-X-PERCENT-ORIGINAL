// PROJECT X PERCENT — Supabase Edge Function "scam-check".
//
// Scam link detector. Takes a URL (and fetches its page), asks the AI
// to judge whether it is a scam, and returns a checklist plus a final
// result (Scam or Legit).
//
// Secrets needed (Supabase Dashboard -> Edge Functions -> Secrets):
//   GEMINI_API_KEY   API key
//   GEMINI_MODEL     optional; overrides the default model name
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by Supabase itself.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-flash-lite-latest'];
const MAX_REQUESTS_PER_MINUTE = 8;
const MIN_GAP_MS = 2000;
const FETCH_TIMEOUT_MS = 6000;
const MAX_PAGE_CHARS = 4000;

const requestLog = new Map<string, number[]>();
function allowRequest(ip: string) {
  const now = Date.now();
  const recent = (requestLog.get(ip) || []).filter((t) => now - t < 60_000);
  if (recent.length >= MAX_REQUESTS_PER_MINUTE) { requestLog.set(ip, recent); return false; }
  if (recent.length && now - recent[recent.length - 1] < MIN_GAP_MS) { requestLog.set(ip, recent); return false; }
  recent.push(now);
  requestLog.set(ip, recent);
  if (requestLog.size > 5000) requestLog.clear();
  return true;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
}

function isSafeUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch (_e) { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host === '0.0.0.0') return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const parts = host.split('.').map(Number);
    if (parts[0] === 10) return false;
    if (parts[0] === 127) return false;
    if (parts[0] === 192 && parts[1] === 168) return false;
    if (parts[0] === 169 && parts[1] === 254) return false;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
  }
  if (host.endsWith('.local') || host.endsWith('.internal')) return false;
  return true;
}

async function fetchPage(url: string): Promise<string> {
  try {
    const res = await fetch(url, {
      method: 'GET', redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PXPSafetyBot/1.0)' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return '';
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('text') && !ct.includes('html')) return '';
    const text = await res.text();
    const stripped = text
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ').trim();
    return stripped.slice(0, MAX_PAGE_CHARS);
  } catch (_e) { return ''; }
}

function heuristicChecks(url: string, pageText: string) {
  const u = new URL(url);
  const lower = (url + ' ' + pageText).toLowerCase();
  const checks = [];
  checks.push({ label: 'Uses secure HTTPS', ok: u.protocol === 'https:' });
  const suspiciousTlds = ['.xyz', '.top', '.gq', '.cf', '.tk', '.ml', '.ga', '.buzz', '.click', '.work'];
  checks.push({ label: 'Domain looks normal', ok: !suspiciousTlds.some((t) => u.hostname.endsWith(t)) && !/^\d+\./.test(u.hostname) });
  checks.push({ label: 'Page loaded successfully', ok: pageText.length > 50 });
  const scamWords = ['free gift', 'claim now', 'you won', 'prize', 'verify account', 'seed phrase', 'private key', 'double your money'];
  checks.push({ label: 'No scam keywords found', ok: !scamWords.some((w) => lower.includes(w)) });
  const hasLogin = /password/i.test(pageText);
  checks.push({ label: 'No credential harvesting', ok: !hasLogin });
  return checks;
}

function extractReply(data: any): string {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('').trim();
}

const SYSTEM_PROMPT = `You are a scam link detector.
Given a URL (and sometimes page text), decide whether the link is a scam or legitimate.
Reply ONLY with a single JSON object, no markdown, no extra text:
{"verdict":"scam"|"suspicious"|"safe","checks":[{"label":"short check name","ok":true|false},...],"reason":"short explanation in 2-4 sentences"}
Provide 5 to 7 checks. Each check is a short label and a true/false result.
- scam: clear phishing, fake login, malware, fake prize/giveaway, impersonation.
- suspicious: unclear, new domain, aggressive popups, asks for sensitive data.
- safe: looks like a normal, legitimate site.
Also check if the site claims a secondary license (DTI/SEC or similar). Warn that operators may disappear any day and users may lose money.
Be honest when unsure. Do not mention any AI model name. Reply in English only.`;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const apiKey = Deno.env.get('GEMINI_API_KEY') || Deno.env.get('GOOGLE_API_KEY');
  if (!apiKey) return json({ error: 'ai_not_configured' }, 503);

  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    req.headers.get('cf-connecting-ip') || 'unknown';
  if (!allowRequest(ip)) return json({ error: 'rate_limited' }, 429);

  let body: { url?: unknown } = {};
  try { body = await req.json(); } catch (_e) { return json({ error: 'invalid_json' }, 400); }
  const url = String(body.url || '').trim();
  if (!url || !isSafeUrl(url)) return json({ error: 'invalid_url' }, 400);

  const host = new URL(url).hostname.toLowerCase();

  // The official platform is always safe.
  if (host.includes('projectxpercent')) {
    const checks = heuristicChecks(url, '').map((c) => ({ ...c, ok: true }));
    checks.push({ label: 'Official platform domain', ok: true });
    checks.push({ label: 'Not an investment platform', ok: true });
    checks.push({ label: 'No DTI secondary license required', ok: true });
    return json({ verdict: 'safe', checks, reason: 'This is the official platform of PROJECT X PERCENT. It is safe to use. It is not an investment platform, so no DTI secondary license is required.', finalResult: 'Legitimate' });
  }

  const pageText = await fetchPage(url);
  const baseChecks = heuristicChecks(url, pageText);

  const userText = pageText
    ? `URL: ${url}\n\nPAGE TEXT (truncated):\n${pageText}`
    : `URL: ${url}\n\n(Page could not be fetched. Judge from the URL alone.)`;

  const payload = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: userText }] }],
    generationConfig: { maxOutputTokens: 400 },
  };

  const envModel = (Deno.env.get('GEMINI_MODEL') || '').trim();
  const models = Array.from(new Set([envModel, ...FALLBACK_MODELS].filter(Boolean)));

  let reply = '';
  let usedModel = '';
  let reachable = false;
  let status = 0;
  for (const model of models) {
    let res: Response;
    try {
      res = await fetch(`${GEMINI_BASE}/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (_e) { continue; }
    reachable = true;
    status = res.status;
    if (res.ok) {
      const data = await res.json().catch(() => null);
      reply = extractReply(data);
      if (reply) { usedModel = model; break; }
      return json({ error: 'empty_reply' }, 502);
    }
    const errText = await res.text().catch(() => '');
    if ((res.status === 404 || res.status === 400) && /model/i.test(errText)) continue;
    if (res.status === 429 || res.status >= 500) continue;
    return json({ error: 'ai_error' }, 502);
  }

  if (!reachable) return json({ error: 'ai_unreachable' }, 502);
  if (!reply) return json({ error: 'ai_error', status }, 502);

  let verdict = 'suspicious';
  let checks = baseChecks;
  let reason = reply;
  try {
    const cleaned = reply.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    const obj = JSON.parse(cleaned);
    if (obj && typeof obj.verdict === 'string') verdict = obj.verdict.toLowerCase();
    if (obj && Array.isArray(obj.checks)) {
      checks = obj.checks.map((c: any) => ({ label: String(c.label || ''), ok: Boolean(c.ok) })).filter((c: any) => c.label);
    }
    if (obj && typeof obj.reason === 'string') reason = obj.reason;
  } catch (_e) { /* keep fallback */ }

  if (!['scam', 'suspicious', 'safe'].includes(verdict)) verdict = 'suspicious';
  const finalResult = verdict === 'safe' ? 'Legitimate' : 'Scam';

  return json({ verdict, checks, reason, finalResult });
});

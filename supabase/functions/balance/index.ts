// PROJECT X PERCENT — Supabase Edge Function "balance".
//
// Reads and credits a player's balance. The Firebase ID token is checked with
// Google before anything is read or written, so only the signed-in player can
// touch their own row.
//
// Secrets needed (Supabase Dashboard -> Edge Functions -> Secrets):
//   FIREBASE_WEB_API_KEY   the apiKey from firebaseConfig in index.html
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by Supabase itself.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Keep these in sync with REWARD_PHP_PER_POINT and FLAPPY_REWARD_PHP_PER_PIPE in index.html.
const REWARD_PHP_PER_POINT = 0.001;
const FLAPPY_REWARD_PHP_PER_PIPE = 0.005;
const REWARD_PHP_PER_POINT_BY_GAME: Record<string, number> = {
  flappy: FLAPPY_REWARD_PHP_PER_PIPE,
  piano: REWARD_PHP_PER_POINT,
};
function rewardRateForGame(game: string) {
  return REWARD_PHP_PER_POINT_BY_GAME[game] ?? REWARD_PHP_PER_POINT;
}
const ALLOWED_GAMES = new Set(['flappy', 'piano']);
// Round proof: the server starts a clock when a round begins, and signs it.
// A round may claim only the points a real player could score in that time.
// Highest possible points per second (generous for real players).
const MAX_POINTS_PER_SECOND: Record<string, number> = {
  flappy: 3,
  piano: 8,
};
// Small free margin for network delay at the start of a round.
const ROUND_GRACE_POINTS: Record<string, number> = {
  flappy: 3,
  piano: 8,
};
// A round older than this cannot be credited.
const ROUND_MAX_AGE_MS = 3 * 60 * 60 * 1000;
// Highest score one finished round may claim, per game. Real play stays far
// below these numbers; a bigger number is a fake or edited score.
const MAX_SCORE_BY_GAME: Record<string, number> = {
  flappy: 250,
  piano: 2000,
};
// Earning limits in pesos for one account, checked against the saved round
// history. Real players stay below these; a script or fake score hits them.
const EARNING_LIMIT_WINDOWS = [
  { label: '5 minutes', ms: 5 * 60 * 1000, maxPhp: 3 },
  { label: '1 hour', ms: 60 * 60 * 1000, maxPhp: 10 },
  { label: '24 hours', ms: 24 * 60 * 60 * 1000, maxPhp: 30 },
];
// Only personal @gmail.com accounts may use the platform. This is checked on
// the server so no one can skip the form and call the API directly.
const ALLOWED_EMAIL_RE = /^[^\s@]+@gmail\.com$/;

function isAllowedEmail(email: string | null | undefined): boolean {
  return ALLOWED_EMAIL_RE.test(String(email || '').trim().toLowerCase());
}

// ---- Access logging (IP + country) and security alerts ----
const geoCache = new Map<string, { country: string; at: number }>();

function getClientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for') || '';
  const first = forwarded.split(',')[0]?.trim() || '';
  return first || req.headers.get('cf-connecting-ip')?.trim() || req.headers.get('x-real-ip')?.trim() || '';
}

function isPrivateIp(ip: string): boolean {
  const value = ip.trim().toLowerCase();
  if (!value) return true;
  if (value === '::1' || value === '0:0:0:0:0:0:0:1') return true;
  if (value.startsWith('127.') || value.startsWith('10.') || value.startsWith('192.168.') || value.startsWith('169.254.')) return true;
  if (value.startsWith('::ffff:127.') || value.startsWith('::ffff:10.') || value.startsWith('::ffff:192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(value)) return true;
  return false;
}

async function lookupCountry(ip: string): Promise<string> {
  if (!ip || !/^[0-9a-fA-F:.]+$/.test(ip) || isPrivateIp(ip)) return '';
  const cached = geoCache.get(ip);
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.country;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}?fields=country_code,success`, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      const country = data && data.success !== false && typeof data.country_code === 'string' ? data.country_code.toUpperCase() : '';
      geoCache.set(ip, { country, at: Date.now() });
      return country;
    }
  } catch (_error) {}
  geoCache.set(ip, { country: '', at: Date.now() - 25 * 60 * 1000 });
  return '';
}

// deno-lint-ignore no-explicit-any
async function touchAccess(db: any, uid: string, ip: string, country: string) {
  if (!ip && !country) return;
  try {
    const { error } = await db.rpc('touch_user_access', { p_uid: uid, p_ip: ip || null, p_country: country || null });
    if (error) console.error('touch_user_access failed:', error.message);
  } catch (error) {
    console.error('touch_user_access error:', error);
  }
}

// deno-lint-ignore no-explicit-any
async function raiseSecurityAlert(db: any, alert: { kind: string; title: string; message: string; severity?: string; uid?: string | null; email?: string | null; ip?: string | null; country?: string | null; details?: Record<string, unknown> }) {
  try {
    const { error } = await db.rpc('create_security_alert', {
      p_kind: alert.kind,
      p_title: alert.title,
      p_message: alert.message,
      p_uid: alert.uid ?? null,
      p_email: alert.email ?? null,
      p_ip: alert.ip ?? null,
      p_country: alert.country ?? null,
      p_details: alert.details ?? {},
      p_severity: alert.severity ?? 'warning',
    });
    if (error) console.error('create_security_alert failed:', error.message);
  } catch (error) {
    console.error('create_security_alert error:', error);
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

// The app's WebView runs from appassets.androidplatform.net and sends the
// platform marker from index.html. Either signal means the player is in the app.
function isAppRequest(req: Request, body: { platform?: string } = {}): boolean {
  if (String(body.platform || '').toLowerCase() === 'app') return true;
  const ua = (req.headers.get('user-agent') || '').toLowerCase();
  const origin = (req.headers.get('origin') || '').toLowerCase();
  const referer = (req.headers.get('referer') || '').toLowerCase();
  if (origin.includes('appassets.androidplatform.net') || referer.includes('appassets.androidplatform.net')) return true;
  if (ua.includes('; wv') && ua.includes('version/')) return true;
  return false;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array | null {
  try {
    const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch (_error) {
    return null;
  }
}

async function roundProofKey(): Promise<CryptoKey | null> {
  const secret = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!secret) return null;
  const raw = new TextEncoder().encode(`pxp-round-proof-v1:${secret}`);
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function signRoundProof(uid: string, game: string, issuedAt: number, roundId: string): Promise<string | null> {
  const key = await roundProofKey();
  if (!key) return null;
  const payload = `${uid}|${game}|${issuedAt}|${roundId}`;
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
  return `${issuedAt}.${roundId}.${toBase64Url(signature)}`;
}

async function verifyRoundProof(uid: string, game: string, token: unknown): Promise<{ ok: boolean; issuedAt?: number }> {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { ok: false };
  const issuedAt = Number(parts[0]);
  const roundId = parts[1];
  const signature = fromBase64Url(parts[2]);
  if (!Number.isFinite(issuedAt) || !/^[A-Za-z0-9-]{8,64}$/.test(roundId) || !signature) return { ok: false };
  const key = await roundProofKey();
  if (!key) return { ok: false };
  const payload = `${uid}|${game}|${issuedAt}|${roundId}`;
  const valid = await crypto.subtle.verify('HMAC', key, signature, new TextEncoder().encode(payload));
  return valid ? { ok: true, issuedAt } : { ok: false };
}

async function verifyFirebaseToken(idToken: string, apiKey: string) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    },
  );
  if (!res.ok) return null;
  const data = await res.json();
  const user = data?.users?.[0];
  if (!user) return null;
  return user as { localId: string; email?: string; emailVerified?: boolean };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const authHeader = req.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return json({ error: 'missing_token' }, 401);

  const firebaseApiKey = Deno.env.get('FIREBASE_WEB_API_KEY');
  if (!firebaseApiKey) return json({ error: 'server_misconfigured' }, 500);

  const user = await verifyFirebaseToken(idToken, firebaseApiKey);
  if (!user) return json({ error: 'unauthorized' }, 401);

  const db = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );

  let body: { action?: string; game?: string; score?: number; rewardId?: string; roundToken?: string; referralCode?: string | null; platform?: string } = {};
  try {
    body = await req.json();
  } catch (_error) {
    return json({ error: 'invalid_json' }, 400);
  }

  const clientIp = getClientIp(req);
  const country = clientIp ? await lookupCountry(clientIp) : '';
  const email = String(user.email ?? '').trim().toLowerCase();

  if (!isAllowedEmail(email)) {
    await raiseSecurityAlert(db, {
      kind: 'non_gmail_account',
      title: 'Non-Gmail account blocked',
      message: `${user.email || 'No email'} tried to use the platform (action: ${body.action || 'unknown'}).`,
      severity: 'high',
      uid: user.localId,
      email: user.email ?? null,
      ip: clientIp,
      country,
      details: { action: body.action || null },
    });
    return json({ error: 'email_not_allowed' }, 403);
  }

  // Emails removed from the platform stay blocked on every action.
  const { data: blockedEmail } = await db
    .from('blocked_emails')
    .select('email')
    .eq('email', email)
    .maybeSingle();
  if (blockedEmail) {
    await raiseSecurityAlert(db, {
      kind: 'blocked_account',
      title: 'Blocked email blocked',
      message: `${user.email || 'No email'} tried to use the platform while blocked (action: ${body.action || 'unknown'}).`,
      severity: 'high',
      uid: user.localId,
      email: user.email ?? null,
      ip: clientIp,
      country,
      details: { action: body.action || null },
    });
    return json({ error: 'account_blocked' }, 403);
  }

  // Makes the account visible in the admin panel as soon as it signs in, even
  // before the email is verified. Nothing is paid out here.
  if (body.action === 'register') {
    const referralCode = typeof body.referralCode === 'string' ? body.referralCode.trim() : null;
    const { data, error } = await db.rpc('register_platform_user', {
      p_uid: user.localId,
      p_email: user.email ?? null,
      p_verified: user.emailVerified === true,
      p_referral_code: referralCode || null,
    });
    if (error) return json({ error: 'register_failed', detail: error.message }, 500);
    if (isAppRequest(req, body)) {
      const { error: activityError } = await db.rpc('mark_referral_app_activity', {
        p_uid: user.localId,
        p_source: 'login',
      });
      if (activityError) console.error('App login mark failed:', activityError.message);
    }
    await touchAccess(db, user.localId, clientIp, country);
    return json({ ok: true, balancePhp: Number(data ?? 0) });
  }

  // Everything else needs a verified email address.
  if (user.emailVerified !== true) return json({ error: 'email_unverified' }, 403);

  if (body.action === 'read') {
    // Creates the row with a ₱0.00 balance on the first visit, then returns
    // the current balance. No free balance is added. Safe to call on every
    // page load.
    const { data, error } = await db.rpc('grant_welcome_bonus', {
      p_uid: user.localId,
      p_email: user.email ?? null,
      p_verified: true,
    });
    if (error) return json({ error: 'read_failed', detail: error.message }, 500);
    await touchAccess(db, user.localId, clientIp, country);
    if (isAppRequest(req, body)) {
      const { error: activityError } = await db.rpc('mark_referral_app_activity', {
        p_uid: user.localId,
        p_source: 'login',
      });
      if (activityError) console.error('App login mark failed:', activityError.message);
    }
    return json({ balancePhp: Number(data ?? 0) });
  }

  // Starts a round clock. The signed token is sent back with the round score,
  // so a score cannot be claimed faster than a real player could play it.
  if (body.action === 'start_round') {
    if (!body.game || !ALLOWED_GAMES.has(body.game)) return json({ error: 'invalid_game' }, 400);
    const issuedAt = Date.now();
    const roundId = crypto.randomUUID();
    const roundToken = await signRoundProof(user.localId, body.game, issuedAt, roundId);
    if (!roundToken) return json({ error: 'server_misconfigured' }, 500);
    return json({ ok: true, roundToken, issuedAt });
  }

  // The invited player tapped the APK download, or the app reported a sign-in.
  // This confirms the referral. The bonus still needs a verified email and it
  // is paid only once.
  if (body.action === 'app_download' || body.action === 'app_login') {
    const source = body.action === 'app_download' ? 'download' : 'login';
    const { data, error } = await db.rpc('mark_referral_app_activity', {
      p_uid: user.localId,
      p_source: source,
    });
    if (error) return json({ error: 'app_activity_failed', detail: error.message }, 500);
    return json({ ok: true, appActivity: data ?? null });
  }

  // Flappy Bird lives: 3 per round. A crash takes one off, and only the
  // rewarded video refills them back to 3. The server holds the count.
  if (body.action === 'lives') {
    const { data, error } = await db.rpc('get_flappy_lives', { p_uid: user.localId });
    if (error) return json({ error: 'lives_failed', detail: error.message }, 500);
    return json({ ok: true, flappyLives: Number(data ?? 3) });
  }

  if (body.action === 'lose_life') {
    const { data, error } = await db.rpc('lose_flappy_life', { p_uid: user.localId });
    if (error) return json({ error: 'lives_failed', detail: error.message }, 500);
    return json({ ok: true, flappyLives: Number(data ?? 0) });
  }

  if (body.action === 'refill_lives') {
    const { data, error } = await db.rpc('refill_flappy_lives', { p_uid: user.localId });
    if (error) return json({ error: 'lives_failed', detail: error.message }, 500);
    return json({ ok: true, flappyLives: Number(data ?? 3) });
  }

  // The player's referral link code plus the friends who signed up with it.
  if (body.action === 'referrals') {
    const { data: code, error: codeError } = await db.rpc('ensure_referral_code', {
      p_uid: user.localId,
    });
    if (codeError) return json({ error: 'referrals_failed', detail: codeError.message }, 500);

    const { data: rows, error: listError } = await db
      .from('referrals')
      .select('referred_email, status, bonus_php, created_at, paid_at')
      .eq('referrer_uid', user.localId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (listError) return json({ error: 'referrals_failed', detail: listError.message }, 500);

    return json({ ok: true, code: code ?? null, bonusPhp: 2, referrals: rows ?? [] });
  }

  // The bell list: announcements for everyone plus this player's own
  // withdrawal events (request sent, then approved or rejected).
  if (body.action === 'notifications') {
    const userEmail = String(user.email ?? '').trim().toLowerCase();
    const emailOk = /^[^\s@,()]+@[^\s@,()]+\.[^\s@,()]+$/.test(userEmail);
    let ticketsQuery = db
      .from('support_tickets')
      .select('id, status, admin_note, created_at, resolved_at')
      .order('created_at', { ascending: false })
      .limit(20);
    if (emailOk) {
      ticketsQuery = ticketsQuery.or(`email.eq.${userEmail},account_email.eq.${userEmail}`);
    }
    const [announcementsRes, withdrawalsRes, referralsRes, ticketsRes, rowRes] = await Promise.all([
      db
        .from('announcements')
        .select('id, title, message, created_at')
        .order('created_at', { ascending: false })
        .limit(20),
      db
        .from('withdrawals')
        .select('id, amount_php, status, created_at, reviewed_at, admin_note, tx_signature, send_after, manual_review')
        .eq('firebase_uid', user.localId)
        .order('created_at', { ascending: false })
        .limit(20),
      db
        .from('referrals')
        .select('id, referred_email, status, bonus_php, created_at, paid_at')
        .eq('referrer_uid', user.localId)
        .order('created_at', { ascending: false })
        .limit(20),
      ticketsQuery,
      db
        .from('balances')
        .select('notifications_read_at')
        .eq('firebase_uid', user.localId)
        .maybeSingle(),
    ]);

    if (announcementsRes.error) {
      return json({ error: 'notifications_failed', detail: announcementsRes.error.message }, 500);
    }
    if (withdrawalsRes.error) {
      return json({ error: 'notifications_failed', detail: withdrawalsRes.error.message }, 500);
    }
    if (referralsRes.error) {
      return json({ error: 'notifications_failed', detail: referralsRes.error.message }, 500);
    }

    const readAt = Date.parse(String(rowRes.data?.notifications_read_at ?? '')) || 0;
    const items: Record<string, unknown>[] = [];

    for (const row of announcementsRes.data ?? []) {
      items.push({
        id: `announcement-${row.id}`,
        kind: 'announcement',
        title: row.title,
        body: row.message,
        time: row.created_at,
      });
    }

    // Support concerns from the AI chat: a Pending alert when the ticket is
    // created, then a separate Success alert when the admin marks it done.
    for (const row of ticketsRes.error ? [] : (ticketsRes.data ?? [])) {
      const code = String(row.id || '').slice(0, 8).toUpperCase();
      items.push({
        id: `support-${row.id}-pending`,
        kind: 'support',
        status: 'Pending',
        title: `Support concern #${code} is pending`,
        body: 'Your concern was received and is waiting for admin review. You will get another notification once it is done.',
        time: row.created_at,
      });
      if (row.status === 'done') {
        items.push({
          id: `support-${row.id}-done`,
          kind: 'support',
          status: 'Success',
          title: `Support concern #${code} is resolved`,
          body: row.admin_note
            ? String(row.admin_note)
            : 'Your concern was reviewed and fixed. Thank you for your patience.',
          time: row.resolved_at || row.created_at,
        });
      }
    }

    const money = (value: unknown) => Number(value ?? 0).toFixed(2);

    // Referral events: a new invited friend, then the ₱2 bonus once verified.
    const nameOf = (email: unknown) => {
      const text = String(email ?? '');
      return text ? `@${text.split('@')[0]}` : 'A friend';
    };
    for (const row of referralsRes.data ?? []) {
      const name = nameOf(row.referred_email);
      const bonus = money(row.bonus_php);
      const paid = row.status === 'Success';
      items.push({
        id: `referral-${row.id}`,
        kind: 'referral',
        status: paid ? 'Success' : 'Pending',
        title: 'New referral',
        body: `${name} signed up with your link. You get ₱${bonus} after they verify their email and download or sign in to the app.`,
        time: row.created_at,
      });
      if (paid) {
        items.push({
          id: `referral-${row.id}-paid`,
          kind: 'referral',
          status: 'Success',
          title: `Referral bonus +₱${bonus}`,
          body: `${name} verified their email and used the app. ₱${bonus} was added to your balance.`,
          time: row.paid_at || row.created_at,
        });
      }
    }

    for (const row of withdrawalsRes.data ?? []) {
      const status = String(row.status || '');
      if (status === 'pending') {
        items.push({
          id: `withdrawal-${row.id}`,
          kind: 'withdrawal',
          status: 'Pending',
          amountPhp: money(row.amount_php),
          title: `Withdrawal ₱${money(row.amount_php)} is pending`,
          body: row.manual_review
            ? 'Your request is waiting for admin review.'
            : 'Your SOL will be sent shortly. If many requests arrive at once, they are sent in order.',
          time: row.created_at,
        });
        continue;
      }
      if (status === 'processing' || status === 'completed' || status === 'failed') {
        if (status === 'completed') {
          items.push({
            id: `withdrawal-${row.id}`,
            kind: 'withdrawal',
            status: 'Success',
            amountPhp: money(row.amount_php),
            title: `Withdrawal ₱${money(row.amount_php)} was sent`,
            body: row.tx_signature
              ? `SOL sent to your wallet. Tx: ${row.tx_signature}`
              : 'SOL was sent to your wallet.',
            time: row.reviewed_at || row.created_at,
          });
        } else if (status === 'failed') {
          items.push({
            id: `withdrawal-${row.id}`,
            kind: 'withdrawal',
            status: 'Rejected',
            amountPhp: money(row.amount_php),
            title: `Withdrawal ₱${money(row.amount_php)} failed`,
            body: 'The SOL payout failed. The amount went back to your balance.',
            time: row.reviewed_at || row.created_at,
          });
        } else {
          items.push({
            id: `withdrawal-${row.id}`,
            kind: 'withdrawal',
            status: 'Pending',
            amountPhp: money(row.amount_php),
            title: `Withdrawal ₱${money(row.amount_php)} is processing`,
            body: 'Your SOL payout is being sent.',
            time: row.created_at,
          });
        }
        continue;
      }

      items.push({
        id: `withdrawal-${row.id}`,
        kind: 'withdrawal',
        status: 'Pending',
        amountPhp: money(row.amount_php),
        title: `Withdrawal ₱${money(row.amount_php)} is pending`,
        body: 'The admin is still reviewing your request.',
        time: row.created_at,
      });
      if (row.reviewed_at && (row.status === 'Success' || row.status === 'Rejected')) {
        const ok = row.status === 'Success';
        items.push({
          id: `withdrawal-${row.id}-review`,
          kind: 'withdrawal',
          status: row.status,
          amountPhp: money(row.amount_php),
          title: ok
            ? `Withdrawal ₱${money(row.amount_php)} was approved`
            : `Withdrawal ₱${money(row.amount_php)} was rejected`,
          body: row.admin_note
            ? String(row.admin_note)
            : ok
              ? 'The money was sent to your account.'
              : 'The amount went back to your balance.',
          time: row.reviewed_at,
        });
      }
    }

    items.sort((a, b) => (Date.parse(String(b.time)) || 0) - (Date.parse(String(a.time)) || 0));
    const unread = items.filter(item => (Date.parse(String(item.time)) || 0) > readAt).length;

    return json({ ok: true, items: items.slice(0, 50), unread });
  }

  // Marks every notification as seen, so the red badge goes away.
  if (body.action === 'notifications_read') {
    const { error } = await db
      .from('balances')
      .update({ notifications_read_at: new Date().toISOString() })
      .eq('firebase_uid', user.localId);
    if (error) return json({ error: 'notifications_failed', detail: error.message }, 500);
    return json({ ok: true });
  }

  // Top Flappy Bird scores. Names are shown as @username, not the full email.
  if (body.action === 'leaderboard') {
    const [boardRes, mineRes] = await Promise.all([
      db
        .from('balances')
        .select('firebase_uid, email, flappy_best, flappy_best_at')
        .gt('flappy_best', 0)
        .order('flappy_best', { ascending: false })
        .order('flappy_best_at', { ascending: true, nullsFirst: false })
        .limit(50),
      db
        .from('balances')
        .select('flappy_best')
        .eq('firebase_uid', user.localId)
        .maybeSingle(),
    ]);
    if (boardRes.error) return json({ error: 'leaderboard_failed', detail: boardRes.error.message }, 500);

    const leaderboard = (boardRes.data ?? []).map((row, index) => {
      const email = String(row.email ?? '');
      const name = email ? email.split('@')[0] : 'Player';
      return {
        rank: index + 1,
        name,
        score: Number(row.flappy_best) || 0,
        bestAt: row.flappy_best_at,
        isMe: row.firebase_uid === user.localId,
      };
    });

    return json({
      ok: true,
      leaderboard,
      myBest: Number(mineRes.data?.flappy_best) || 0,
    });
  }

  if (body.action === 'credit') {
    if (!body.game || !ALLOWED_GAMES.has(body.game)) return json({ error: 'invalid_game' }, 400);
    const points = Math.floor(Number(body.score) || 0);
    if (points <= 0) return json({ error: 'invalid_score' }, 400);

    // Every round must carry a valid reward id, so every credit is recorded in
    // reward_credits and no credit can skip the checks below.
    const rewardId = typeof body.rewardId === 'string' ? body.rewardId.trim() : '';
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(rewardId)) return json({ error: 'invalid_reward_id' }, 400);

    const game = body.game;
    const maxScore = MAX_SCORE_BY_GAME[game] || 0;
    const amount = points * rewardRateForGame(game);

    const readBalance = async () => {
      const { data } = await db
        .from('balances')
        .select('balance_php')
        .eq('firebase_uid', user.localId)
        .maybeSingle();
      return Number(data?.balance_php ?? 0);
    };

    // A rejected round is not paid. The reply still carries the current
    // balance, so the app drops the round instead of retrying it forever.
    const rejectRound = async (reason: string, message: string, extra: Record<string, unknown> = {}) => {
      await raiseSecurityAlert(db, {
        kind: 'credit_rejected',
        title: 'Fake score rejected',
        message,
        severity: 'high',
        uid: user.localId,
        email: user.email ?? null,
        ip: clientIp,
        country,
        details: { reason, game, points, amountPhp: amount, ...extra },
      });
      return json({
        balancePhp: await readBalance(),
        credited: false,
        rejected: true,
        error: 'score_rejected',
        reason,
        points: 0,
        flappyBest: null,
      });
    };

    if (points > maxScore) {
      return await rejectRound(
        'score_too_high',
        `${user.email || 'A player'} tried to claim ${points} ${game} points in one round (limit ${maxScore}). Possible edited score.`,
      );
    }

    // Every round needs a server-signed start token, and the score must fit
    // the real time that passed since the round started.
    const proof = await verifyRoundProof(user.localId, game, body.roundToken);
    if (!proof.ok) {
      return await rejectRound(
        'round_proof_invalid',
        `${user.email || 'A player'} tried to claim ${points} ${game} points without a valid round start token. Possible edited score or API call.`,
      );
    }
    const elapsedMs = Date.now() - Number(proof.issuedAt || 0);
    if (elapsedMs < 0 || elapsedMs > ROUND_MAX_AGE_MS) {
      return await rejectRound(
        'round_expired',
        `${user.email || 'A player'} tried to claim ${points} ${game} points for an expired or future round token.`,
        { elapsedMs },
      );
    }
    const maxByTime = Math.ceil(
      (elapsedMs / 1000) * (MAX_POINTS_PER_SECOND[game] || 0) + (ROUND_GRACE_POINTS[game] || 0),
    );
    if (points > maxByTime) {
      return await rejectRound(
        'score_too_fast',
        `${user.email || 'A player'} tried to claim ${points} ${game} points after ${(elapsedMs / 1000).toFixed(1)}s (limit ${maxByTime} for that time). Possible bot or edited score.`,
        { elapsedMs, maxByTime },
      );
    }

    // Earning limits: add up this account's saved rounds inside each window.
    const nowMs = Date.now();
    const oldestWindow = EARNING_LIMIT_WINDOWS[EARNING_LIMIT_WINDOWS.length - 1];
    const { data: recentRows } = await db
      .from('reward_credits')
      .select('amount_php, created_at')
      .eq('firebase_uid', user.localId)
      .gte('created_at', new Date(nowMs - oldestWindow.ms).toISOString())
      .limit(1000);
    const recent = Array.isArray(recentRows) ? recentRows : [];
    for (const win of EARNING_LIMIT_WINDOWS) {
      const cutoff = nowMs - win.ms;
      let used = 0;
      for (const row of recent) {
        const time = Date.parse(String(row.created_at ?? ''));
        if (Number.isFinite(time) && time >= cutoff) used += Number(row.amount_php) || 0;
      }
      if (used + amount > win.maxPhp + 1e-9) {
        return await rejectRound(
          'earning_limit',
          `${user.email || 'A player'} hit the ${win.label} earning limit: PHP ${(used + amount).toFixed(2)} claimed against PHP ${win.maxPhp.toFixed(2)} allowed (${game}, ${points} points).`,
          { window: win.label, usedPhp: Math.round(used * 10000) / 10000, limitPhp: win.maxPhp },
        );
      }
    }

    // Paid once per reward id, and always recorded in reward_credits.
    const { data, error } = await db.rpc('credit_balance_once', {
      p_uid: user.localId,
      p_email: user.email ?? null,
      p_reward_id: rewardId,
      p_amount: amount,
      p_points: points,
      p_game: game,
    });
    if (error) return json({ error: 'credit_failed', detail: error.message }, 500);
    const balancePhp = Number(data?.balancePhp ?? 0);
    const credited = data?.credited === true;

    // Flappy Bird keeps only the highest score for the leaderboard.
    let flappyBest: number | null = null;
    if (game === 'flappy' && credited) {
      const { data: best, error: bestError } = await db.rpc('record_flappy_best', {
        p_uid: user.localId,
        p_score: points,
      });
      if (!bestError) flappyBest = Number(best) || 0;
    }

    await touchAccess(db, user.localId, clientIp, country);
    return json({
      balancePhp,
      credited,
      creditedPhp: amount,
      points,
      flappyBest,
    });
  }

  return json({ error: 'invalid_action' }, 400);
});

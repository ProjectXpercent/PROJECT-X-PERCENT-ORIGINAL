// PROJECT X PERCENT — Supabase Edge Function "withdraw".
//
// The player requests a cash-out. The Firebase ID token is checked with Google,
// then the amount is taken off the balance at once and a Pending row is made.
//
// Methods: GCash, Maya, Bank Transfer and Solana (SOL). The amount is always
// in PHP. For SOL, the peso amount is converted to SOL with the live rate.
//
// Secrets needed (Supabase Dashboard -> Edge Functions -> Secrets):
//   FIREBASE_WEB_API_KEY   the apiKey from firebaseConfig in index.html
//   SOL_PHP_RATE           optional; fixed SOL price in PHP if the live rate fails
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by Supabase itself.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const SOL_METHOD = 'Solana (SOL)';
const ALLOWED_METHODS = new Set(['GCash', 'Maya', 'Bank Transfer', SOL_METHOD]);
const MIN_WITHDRAWAL_PHP = 5;
// A Solana wallet address is 32 to 44 base58 characters.
const SOL_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// Only personal @gmail.com accounts may use the platform.
const ALLOWED_EMAIL_RE = /^[^\s@]+@gmail\.com$/;

function isAllowedEmail(email: string | null | undefined): boolean {
  return ALLOWED_EMAIL_RE.test(String(email || '').trim().toLowerCase());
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
  if (!user || user.emailVerified !== true) return null;
  return user as { localId: string; email?: string };
}

// IP address of the caller, from the proxy headers of the platform.
function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for') || '';
  const first = forwarded.split(',')[0]?.trim() || '';
  return first || req.headers.get('cf-connecting-ip')?.trim() || req.headers.get('x-real-ip')?.trim() || '';
}

// Country of the caller (for example "PH"). Returns '' when it cannot be read.
// Players outside the Philippines may withdraw with Solana (SOL) only.
async function getRequestCountry(req: Request): Promise<string> {
  const ip = clientIp(req);
  if (!ip || !/^[0-9a-fA-F:.]+$/.test(ip)) return '';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}?fields=country_code,success`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data && data.success !== false && typeof data.country_code === 'string' && data.country_code) {
        return data.country_code.toUpperCase();
      }
    }
  } catch (_error) {
    // Unknown country: the request is not blocked here.
  }
  return '';
}

// SOL price in PHP. Uses the live rate from CoinGecko, then the fixed
// SOL_PHP_RATE secret if the live rate cannot be read.
async function getSolPhpRate(): Promise<number | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=php',
      { signal: controller.signal },
    );
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      const rate = Number(data?.solana?.php);
      if (Number.isFinite(rate) && rate > 0) return rate;
    }
  } catch (_error) {
    // Falls through to the fixed secret.
  }
  const fixed = Number(Deno.env.get('SOL_PHP_RATE') || 0);
  if (Number.isFinite(fixed) && fixed > 0) return fixed;
  return null;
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

  let body: {
    action?: string;
    amount?: number;
    paymentMethod?: string;
    accountNumber?: string;
  } = {};
  try {
    body = await req.json();
  } catch (_error) {
    return json({ error: 'invalid_json' }, 400);
  }

  const ip = clientIp(req);
  const country = await getRequestCountry(req);

  if (!isAllowedEmail(user.email)) {
    await raiseSecurityAlert(db, {
      kind: 'non_gmail_withdrawal',
      title: 'Non-Gmail withdrawal blocked',
      message: `${user.email || 'No email'} tried to use the withdrawal service (action: ${body.action || 'unknown'}).`,
      severity: 'high',
      uid: user.localId,
      email: user.email ?? null,
      ip,
      country,
      details: { action: body.action || null },
    });
    return json({ error: 'email_not_allowed' }, 403);
  }

  // Emails removed from the platform stay blocked on every action.
  const cleanEmail = String(user.email || '').trim().toLowerCase();
  const { data: blockedEmail } = await db
    .from('blocked_emails')
    .select('email')
    .eq('email', cleanEmail)
    .maybeSingle();
  if (blockedEmail) {
    await raiseSecurityAlert(db, {
      kind: 'blocked_account',
      title: 'Blocked email blocked',
      message: `${user.email || 'No email'} tried to use the withdrawal service while blocked (action: ${body.action || 'unknown'}).`,
      severity: 'high',
      uid: user.localId,
      email: user.email ?? null,
      ip,
      country,
      details: { action: body.action || null },
    });
    return json({ error: 'account_blocked' }, 403);
  }

  try {
    await db.rpc('touch_user_access', { p_uid: user.localId, p_ip: ip || null, p_country: country || null });
  } catch (_error) {}

  // Current SOL price in PHP for the withdraw form.
  if (body.action === 'sol_rate') {
    const rate = await getSolPhpRate();
    if (rate === null) return json({ error: 'rate_unavailable' }, 503);
    return json({ solPhpRate: rate, minPhp: MIN_WITHDRAWAL_PHP });
  }

  if (body.action === 'mine') {
    const { data, error } = await db
      .from('withdrawals')
              .select('id, amount_php, amount_sol, sol_php_rate, fee_sol, fee_php, asset, payment_method, account_number, status, reference_number, admin_note, tx_signature, payout_network, payout_error, created_at, reviewed_at')
      .eq('firebase_uid', user.localId)
      .order('created_at', { ascending: false })
      .limit(20);
    if (error) return json({ error: 'read_failed', detail: error.message }, 500);
    return json({ withdrawals: data ?? [] });
  }

  if (body.action === 'request') {
    const amount = Number(body.amount);
    const method = String(body.paymentMethod || '');
    const account = String(body.accountNumber || '').trim();
    const isSol = method === SOL_METHOD;

    if (!ALLOWED_METHODS.has(method)) return json({ error: 'invalid_method' }, 400);
    if (!Number.isFinite(amount) || amount <= 0) {
      return json({ error: 'invalid_amount' }, 400);
    }

    // Outside the Philippines only Solana (SOL) is allowed.
    if (!isSol) {
      if (country && country !== 'PH') {
        return json({ error: 'sol_only', country }, 400);
      }
    }

    let phpAmount = amount;
    let solAmount: number | null = null;
    let solRate: number | null = null;

    if (isSol) {
      if (!SOL_ADDRESS_RE.test(account)) return json({ error: 'invalid_wallet' }, 400);
      const rate = await getSolPhpRate();
      if (rate === null) return json({ error: 'rate_unavailable' }, 503);
      solRate = Math.round(rate * 10000) / 10000;
      // The request amount is in pesos. Convert it to SOL for the payout.
      phpAmount = Math.round(amount * 100) / 100;
      solAmount = Math.round((phpAmount / solRate) * 1e8) / 1e8;
    } else if (account.length < 5 || account.length > 40) {
      return json({ error: 'invalid_account' }, 400);
    }

    if (!Number.isFinite(phpAmount) || phpAmount < MIN_WITHDRAWAL_PHP) {
      return json({ error: 'minimum_withdrawal', minimum: MIN_WITHDRAWAL_PHP, solPhpRate: solRate }, 400);
    }

    const rounded = Math.round(phpAmount * 100) / 100;
    const { data: blockedWallet } = await db
      .from('blocked_wallets')
      .select('wallet')
      .eq('wallet', account)
      .maybeSingle();
    if (blockedWallet) {
      await raiseSecurityAlert(db, {
        kind: 'blocked_wallet',
        title: 'Blocked wallet blocked',
        message: `${user.email || 'No email'} tried to withdraw to blocked wallet ${account}.`,
        severity: 'high',
        uid: user.localId,
        email: user.email ?? null,
        ip,
        country,
        details: { wallet: account, method, amountPhp: rounded },
      });
      return json({ error: 'wallet_blocked' }, 403);
    }
    const { data, error } = await db.rpc('request_withdrawal', {
      p_uid: user.localId,
      p_email: user.email ?? null,
      p_amount: rounded,
      p_method: method,
      p_account: account,
      p_sol_amount: solAmount,
      p_sol_php_rate: solRate,
    });

    if (error) {
      const message = error.message || '';
      if (message.includes('account_blocked')) {
        return json({ error: 'account_blocked' }, 403);
      }
      if (message.includes('wallet_blocked')) {
        return json({ error: 'wallet_blocked' }, 403);
      }
      if (message.includes('insufficient_balance')) {
        return json({ error: 'insufficient_balance' }, 400);
      }
      if (message.includes('minimum_withdrawal')) {
        return json({ error: 'minimum_withdrawal', minimum: MIN_WITHDRAWAL_PHP, solPhpRate: solRate }, 400);
      }
      return json({ error: 'request_failed', detail: message }, 500);
    }

    if (data) {
      try {
        await db.from('withdrawals').update({ ip_address: ip || null, country: country || null }).eq('id', data);
      } catch (_error) {}
    }

    const { data: balanceRow } = await db
      .from('balances')
      .select('balance_php')
      .eq('firebase_uid', user.localId)
      .maybeSingle();

    return json({
      id: data,
      amountPhp: rounded,
      amountSol: solAmount,
      solPhpRate: solRate,
      balancePhp: Number(balanceRow?.balance_php ?? 0),
    });
  }

  return json({ error: 'invalid_action' }, 400);
});

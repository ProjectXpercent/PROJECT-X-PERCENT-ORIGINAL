// PROJECT X PERCENT — Supabase Edge Function "admin".
//
// Secure data feed for admin.html. The caller must be signed in with Firebase,
// and the verified email must be the admin email below. No key is typed by hand.
//
// Secrets needed (Supabase Dashboard -> Edge Functions -> Secrets):
//   FIREBASE_WEB_API_KEY   the apiKey from firebaseConfig in index.html
//   ADMIN_EMAIL            optional; overrides the default admin email
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by Supabase itself.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
} from 'npm:@solana/web3.js@1.98.4';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// The only account that may open the admin panel.
const DEFAULT_ADMIN_EMAIL = 'apostolicjoemerlucero22@gmail.com';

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

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function decodeBase58(input: string): Uint8Array {
  const bytes = [0];
  for (const char of input) {
    const value = B58_ALPHABET.indexOf(char);
    if (value < 0) throw new Error('Invalid base58 character');
    let carry = value;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let i = 0; i < input.length && input[i] === '1'; i++) bytes.push(0);
  return Uint8Array.from(bytes.reverse());
}

function loadHotWallet(): Keypair | null {
  const raw = (Deno.env.get('SOLANA_PRIVATE_KEY') || '').trim();
  if (!raw) return null;
  try {
    let secret: Uint8Array;
    if (raw.startsWith('[')) {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return null;
      secret = Uint8Array.from(parsed);
    } else {
      secret = decodeBase58(raw);
    }
    if (secret.length === 64) return Keypair.fromSecretKey(secret);
    if (secret.length === 32) return Keypair.fromSeed(secret);
    return null;
  } catch (_error) {
    return null;
  }
}

function rpcForNetwork(network: string | null | undefined): { network: string; rpcUrl: string } {
  const raw = String(network || Deno.env.get('SOLANA_NETWORK') || 'devnet').trim().toLowerCase();
  const isMainnet = raw === 'mainnet' || raw === 'mainnet-beta';
  const net = isMainnet ? 'mainnet-beta' : 'devnet';
  const custom = (Deno.env.get('SOLANA_RPC_URL') || '').trim();
  const defaultUrl = net === 'mainnet-beta'
    ? 'https://api.mainnet-beta.solana.com'
    : 'https://api.devnet.solana.com';
  return { network: net, rpcUrl: (!network && custom) ? custom : defaultUrl };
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

type HotDeposit = {
  signature: string;
  amountSol: number;
  from: string;
  time: string | null;
};

// Recent SOL deposits that came INTO the hot wallet. Payouts sent out are skipped.
async function getHotWalletDeposits(
  connection: Connection,
  owner: PublicKey,
  limit = 10,
): Promise<HotDeposit[]> {
  try {
    const sigs = await connection.getSignaturesForAddress(owner, { limit }, 'confirmed');
    const rows = await Promise.all(
      sigs
        .filter((item) => !item.err)
        .map(async (item) => {
          try {
            const tx = await connection.getParsedTransaction(item.signature, {
              maxSupportedTransactionVersion: 0,
              commitment: 'confirmed',
            });
            if (!tx || !tx.meta || tx.meta.err) return null;
            const keys = tx.transaction.message.accountKeys;
            const idx = keys.findIndex((key) => key.pubkey.equals(owner));
            if (idx < 0) return null;
            const delta = tx.meta.postBalances[idx] - tx.meta.preBalances[idx];
            if (delta <= 0) return null;
            const sender = keys.find((key) => key.signer && !key.pubkey.equals(owner));
            return {
              signature: item.signature,
              amountSol: delta / LAMPORTS_PER_SOL,
              from: sender ? sender.pubkey.toBase58() : '',
              time: item.blockTime ? new Date(item.blockTime * 1000).toISOString() : null,
            };
          } catch (_error) {
            return null;
          }
        }),
    );
    return rows.filter((row): row is HotDeposit => Boolean(row));
  } catch (error) {
    console.error('Hot wallet deposits check failed:', error);
    return [];
  }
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

  const adminEmail = (Deno.env.get('ADMIN_EMAIL') || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
  if (!user.email || user.email.trim().toLowerCase() !== adminEmail) {
    return json({ error: 'not_admin' }, 403);
  }

  const db = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );

  let body: {
    action?: string;
    id?: string;
    decision?: string;
    referenceNumber?: string;
    adminNote?: string;
    title?: string;
    message?: string;
  } = {};
  try {
    body = await req.json();
  } catch (_error) {
    return json({ error: 'invalid_json' }, 400);
  }

  if (body.action === 'overview') {
    const [usersRes, withdrawalsRes, announcementsRes, ticketsRes, alertsRes] = await Promise.all([
      db
        .from('balances')
        .select('firebase_uid, email, balance_php, total_points, flappy_best, flappy_best_at, updated_at, signup_ip, signup_country, last_ip, last_country')
        .order('updated_at', { ascending: false })
        .limit(1000),
      db
        .from('withdrawals')
        .select('id, firebase_uid, user_id, email, amount_php, amount_sol, sol_php_rate, fee_sol, fee_php, asset, payment_method, account_number, wallet_address, status, reference_number, admin_note, tx_signature, payout_network, payout_error, send_after, manual_review, created_at, reviewed_at, ip_address, country')
        .order('created_at', { ascending: false })
        .limit(500),
      db
        .from('announcements')
        .select('id, title, message, created_at')
        .order('created_at', { ascending: false })
        .limit(20),
      db
        .from('support_tickets')
        .select('id, name, email, concern, status, admin_note, created_at, resolved_at')
        .order('created_at', { ascending: false })
        .limit(300),
      db
        .from('security_alerts')
        .select('id, kind, severity, title, message, firebase_uid, email, ip_address, country, details, created_at, read_at')
        .order('created_at', { ascending: false })
        .limit(100),
    ]);

    if (usersRes.error) return json({ error: 'users_failed', detail: usersRes.error.message }, 500);
    if (withdrawalsRes.error) {
      return json({ error: 'withdrawals_failed', detail: withdrawalsRes.error.message }, 500);
    }

    // Hot wallet balance and deposits (Solana). Safe to fail: never block the overview.
    let hotWallet: { address: string; balanceSol: number; network: string; balancePhp: number | null } | null = null;
    let deposits: HotDeposit[] = [];
    let solPhpRate: number | null = null;
    try {
      const sender = loadHotWallet();
      solPhpRate = await getSolPhpRate().catch(() => null);
      if (sender) {
        const { network, rpcUrl } = rpcForNetwork(null);
        const connection = new Connection(rpcUrl, 'confirmed');
        const balanceLamports = await connection.getBalance(sender.publicKey, 'confirmed');
        const balanceSol = balanceLamports / LAMPORTS_PER_SOL;
        hotWallet = {
          address: sender.publicKey.toBase58(),
          balanceSol,
          balancePhp: solPhpRate !== null ? Math.round(balanceSol * solPhpRate * 100) / 100 : null,
          network,
        };
        deposits = await getHotWalletDeposits(connection, sender.publicKey, 10);
      }
    } catch (error) {
      console.error('Hot wallet balance check failed:', error);
    }
    if (solPhpRate === null) {
      // The rate can still be read when the RPC check failed.
      solPhpRate = await getSolPhpRate().catch(() => null);
    }

    const securityAlerts = alertsRes.error ? [] : (alertsRes.data ?? []);

    return json({
      users: usersRes.data ?? [],
      withdrawals: withdrawalsRes.data ?? [],
      announcements: announcementsRes.error ? [] : (announcementsRes.data ?? []),
      tickets: ticketsRes.error ? [] : (ticketsRes.data ?? []),
      securityAlerts,
      unreadAlerts: securityAlerts.filter((row: { read_at?: string | null }) => !row.read_at).length,
      hotWallet,
      deposits,
      solPhpRate,
      serverTime: new Date().toISOString(),
    });
  }

  // Marks all security alerts as read in the admin panel.
  if (body.action === 'mark_alerts_read') {
    const { error } = await db
      .from('security_alerts')
      .update({ read_at: new Date().toISOString() })
      .is('read_at', null);
    if (error) return json({ error: 'alerts_failed', detail: error.message }, 500);
    return json({ ok: true });
  }

  // Posts an announcement. Every player sees it in the notification bell.
  if (body.action === 'announce') {
    const title = String(body.title || '').trim();
    const message = String(body.message || '').trim();
    if (title.length < 3) return json({ error: 'invalid_title' }, 400);
    if (message.length < 3) return json({ error: 'invalid_message' }, 400);

    const { data, error } = await db
      .from('announcements')
      .insert({ title: title.slice(0, 80), message: message.slice(0, 500) })
      .select('id, title, message, created_at')
      .single();
    if (error) return json({ error: 'announce_failed', detail: error.message }, 500);
    return json({ ok: true, announcement: data });
  }

  if (body.action === 'review') {
    const id = String(body.id || '');
    const decision = String(body.decision || '');
    if (!id) return json({ error: 'missing_id' }, 400);
    if (decision !== 'Success' && decision !== 'Rejected') {
      return json({ error: 'invalid_decision' }, 400);
    }

    // Never approve a withdrawal for an account that is not @gmail.com.
    if (decision === 'Success') {
      const { data: row } = await db.from('withdrawals').select('email').eq('id', id).maybeSingle();
      if (row && !/^[^\s@]+@gmail\.com$/.test(String(row.email || '').trim().toLowerCase())) {
        return json({ error: 'email_not_allowed' }, 403);
      }
    }

    const { error } = await db.rpc('review_withdrawal', {
      p_id: id,
      p_status: decision,
      p_reference: body.referenceNumber ?? null,
      p_note: body.adminNote ?? null,
    });

    if (error) {
      const message = error.message || '';
      if (message.includes('already_reviewed')) {
        return json({ error: 'already_reviewed' }, 409);
      }
      if (message.includes('not_found')) return json({ error: 'not_found' }, 404);
      return json({ error: 'review_failed', detail: message }, 500);
    }

    return json({ ok: true, id, decision });
  }

  // Approves a held SOL payout. The worker sends the SOL on its next run.
  if (body.action === 'approve_sol') {
    const id = String(body.id || '');
    if (!id) return json({ error: 'missing_id' }, 400);
    const { error } = await db.rpc('approve_solana_payout', { p_id: id });
    if (error) {
      const message = error.message || '';
      if (message.includes('not_pending')) return json({ error: 'already_reviewed' }, 409);
      return json({ error: 'approve_failed', detail: message }, 500);
    }
    return json({ ok: true, id, decision: 'Approved' });
  }

  // Rejects a pending SOL payout and returns the pesos to the player.
  if (body.action === 'reject_sol') {
    const id = String(body.id || '');
    if (!id) return json({ error: 'missing_id' }, 400);
    const { error } = await db.rpc('reject_solana_payout', {
      p_id: id,
      p_note: body.adminNote ?? 'Rejected by admin',
    });
    if (error) {
      const message = error.message || '';
      if (message.includes('not_pending')) return json({ error: 'already_reviewed' }, 409);
      if (message.includes('not_found')) return json({ error: 'not_found' }, 404);
      return json({ error: 'reject_failed', detail: message }, 500);
    }
    return json({ ok: true, id, decision: 'Rejected' });
  }

  // Marks a support concern from the AI chat as done. The optional message
  // shows in the player's notification bell.
  if (body.action === 'resolve_ticket') {
    const id = String(body.id || '');
    if (!id) return json({ error: 'missing_id' }, 400);
    const message = String(body.message || '').trim().slice(0, 500);

    const { data, error } = await db
      .from('support_tickets')
      .update({
        status: 'done',
        resolved_at: new Date().toISOString(),
        admin_note: message || null,
      })
      .eq('id', id)
      .eq('status', 'open')
      .select('id')
      .maybeSingle();

    if (error) return json({ error: 'ticket_failed', detail: error.message }, 500);
    if (!data) return json({ error: 'already_done' }, 409);
    return json({ ok: true, id });
  }

  return json({ error: 'invalid_action' }, 400);
});

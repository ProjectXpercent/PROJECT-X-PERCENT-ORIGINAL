// PROJECT X PERCENT — Supabase Edge Function "auto-payout-solana".
//
// Sends SOL from the hot wallet to the player's wallet automatically.
// The private key stays in Supabase Secrets and is never sent to the browser.
//
// Flow:
//   1. Verify the Firebase ID token (only signed-in, verified players).
//   2. Convert the peso amount to SOL with the live rate.
//   3. Call lock_solana_payout: in one database transaction it locks the player,
//      checks the daily limit and the balance, takes the PHP value off the
//      balance and inserts a "pending" row.
//        - Under 150 PHP: send_after = now() + 20 seconds (short pending wait).
//        - 150 PHP or more: held (send_after is null) for admin review.
//   4. A scheduled tick (action "process_pending", called by pg_cron every
//      20 seconds) claims up to 20 due rows with claim_due_solana_payouts,
//      sends the SOL one by one in order (oldest due first) with
//      SystemProgram.transfer, and waits for confirmation.
//   5. On success, call complete_solana_payout (status "completed", tx signature).
//      On failure, call fail_solana_payout (status "failed", money goes back).
//
// Secrets (Supabase Dashboard -> Edge Functions -> Secrets):
//   SOLANA_PRIVATE_KEY   hot wallet secret key: JSON array from solana-keygen, or base58
//   FIREBASE_WEB_API_KEY the apiKey from firebaseConfig in index.html
//   SOLANA_NETWORK       optional; "devnet" (default) or "mainnet-beta"
//   SOLANA_RPC_URL       optional; custom RPC endpoint (overrides SOLANA_NETWORK)
//   SOL_MAX_PER_TX       optional; max SOL per payout (default 0.5)
//   SOL_DAILY_MAX        optional; max SOL per player per day (default 2)
//   SOL_PHP_RATE         optional; fixed SOL price in PHP if the live rate fails
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set by Supabase itself.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
} from 'npm:@solana/web3.js@1.98.4';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const MIN_WITHDRAWAL_PHP = 5;
// Payouts of this size or more are held for admin review.
const MANUAL_REVIEW_PHP = 150;
const SOL_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// Only personal @gmail.com accounts may use the platform.
const ALLOWED_EMAIL_RE = /^[^\s@]+@gmail\.com$/;

function isAllowedEmail(email: string | null | undefined): boolean {
  return ALLOWED_EMAIL_RE.test(String(email || '').trim().toLowerCase());
}

// Emails and wallets removed from the platform stay blocked.
// deno-lint-ignore no-explicit-any
async function isBlockedEmail(db: any, email: string | null | undefined): Promise<boolean> {
  const value = String(email || '').trim().toLowerCase();
  if (!value) return true;
  const { data } = await db.from('blocked_emails').select('email').eq('email', value).maybeSingle();
  return !!data;
}

// deno-lint-ignore no-explicit-any
async function isBlockedWallet(db: any, wallet: string | null | undefined): Promise<boolean> {
  const value = String(wallet || '').trim();
  if (!value) return false;
  const { data } = await db.from('blocked_wallets').select('wallet').eq('wallet', value).maybeSingle();
  return !!data;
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
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

type DueRow = {
  id: string;
  firebase_uid?: string;
  email?: string;
  wallet_address?: string;
  amount_php?: number | string;
  amount_sol?: number | string;
  sol_php_rate?: number | string;
  payout_network?: string;
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

function envNumber(name: string, fallback: number): number {
  const value = Number(Deno.env.get(name) || '');
  return Number.isFinite(value) && value >= 0 ? value : fallback;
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

// Small base58 decoder, so no extra package is needed for a base58 secret key.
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

// Reads the hot wallet from the SOLANA_PRIVATE_KEY secret.
// Accepts the JSON array from `solana-keygen` or a base58 secret key.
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

// Sends SOL and waits for confirmation. Throws on failure. Returns the signature.
async function sendSol(
  sender: Keypair,
  recipient: PublicKey,
  lamports: number,
  connection: Connection,
): Promise<string> {
  let signature = '';
  try {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
    const transaction = new Transaction({
      feePayer: sender.publicKey,
      blockhash,
      lastValidBlockHeight,
    }).add(
      SystemProgram.transfer({
        fromPubkey: sender.publicKey,
        toPubkey: recipient,
        lamports,
      }),
    );
    transaction.sign(sender);
    signature = await connection.sendRawTransaction(transaction.serialize(), {
      skipPreflight: false,
      maxRetries: 3,
    });
    const confirmation = await connection.confirmTransaction(
      { signature, blockhash, lastValidBlockHeight },
      'confirmed',
    );
    if (confirmation.value.err) {
      throw new Error(`Transaction failed: ${JSON.stringify(confirmation.value.err)}`);
    }
    return signature;
  } catch (error) {
    // A timeout does not always mean the transaction failed. Check its status
    // before giving the money back, so a landed transaction is not refunded.
    if (signature) {
      try {
        const statuses = await connection.getSignatureStatuses([signature]);
        const status = statuses.value?.[0];
        if (
          status && !status.err &&
          (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')
        ) {
          return signature;
        }
      } catch (_checkError) {
        // Treat as not landed.
      }
    }
    throw error;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  let body: {
    action?: string;
    amountPhp?: number;
    amountSol?: number;
    walletAddress?: string;
  } = {};
  try {
    body = await req.json();
  } catch (_error) {
    return json({ error: 'invalid_json' }, 400);
  }

  const db = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );

  // ---- Worker: sends SOL payouts that are due (called by pg_cron) ----
  // Only sends rows that are already due (send_after passed) or approved by the
  // admin. claim_due_solana_payouts locks each row, so repeated calls cannot
  // pay the same request twice.
  if (body.action === 'process_pending') {
    // Only the scheduled server job may start a payout run. The job sends the
    // service role key in the x-internal-key header.
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    const internalKey = req.headers.get('x-internal-key') || '';
    if (!serviceKey || internalKey !== serviceKey) {
      return json({ error: 'forbidden' }, 403);
    }

    const sender = loadHotWallet();
    if (!sender) return json({ error: 'solana_not_configured' }, 500);

    // AI guard: hold risky pending withdrawals before they are claimed and sent.
    // Safe to fail: database rules still hold accounts with security alerts.
    try {
      const guardRes = await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/admin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': serviceKey,
          'Authorization': `Bearer ${serviceKey}`,
          'x-internal-key': serviceKey,
        },
        body: JSON.stringify({ action: 'ai_guard', source: 'auto_payout' }),
        signal: AbortSignal.timeout(25_000),
      });
      if (!guardRes.ok) console.error('AI guard returned', guardRes.status);
    } catch (guardError) {
      console.error('AI guard failed:', guardError);
    }

    // Claim up to 20 due payouts per run. Rows are sent one by one, in order
    // (oldest send_after first), so a burst of requests is a clean queue.
    const { data: dueRows, error: claimError } = await db.rpc('claim_due_solana_payouts', {
      p_limit: 20,
    });
    if (claimError) {
      console.error('claim_due_solana_payouts failed:', claimError.message);
      return json({ error: 'claim_failed', detail: claimError.message }, 500);
    }

    const rows = (Array.isArray(dueRows) ? dueRows : []) as DueRow[];
    const results: Array<Record<string, unknown>> = [];

    for (const row of rows) {
      const withdrawalId = String(row.id || '');
      if (!withdrawalId) continue;
      try {
        // Do not pay a withdrawal that belongs to a non-@gmail.com account.
        if (!isAllowedEmail(row.email)) {
          await raiseSecurityAlert(db, {
            kind: 'non_gmail_payout',
            title: 'Non-Gmail payout blocked',
            message: `Payout for ${row.email || row.firebase_uid || 'unknown'} was stopped because it is not a @gmail.com account.`,
            severity: 'high',
            uid: row.firebase_uid ?? null,
            email: row.email ?? null,
            details: { withdrawal_id: withdrawalId, wallet: row.wallet_address ?? null, amount_php: row.amount_php ?? null },
          });
          throw new Error('email_not_allowed');
        }
        const wallet = String(row.wallet_address || '').trim();
        if (await isBlockedEmail(db, row.email)) {
          await raiseSecurityAlert(db, {
            kind: 'blocked_payout',
            title: 'Blocked payout stopped',
            message: `Payout for ${row.email || row.firebase_uid || 'unknown'} was stopped because the email is blocked.`,
            severity: 'high',
            uid: row.firebase_uid ?? null,
            email: row.email ?? null,
            details: { withdrawal_id: withdrawalId, wallet: wallet || null, amount_php: row.amount_php ?? null },
          });
          throw new Error('account_blocked');
        }
        if (await isBlockedWallet(db, wallet)) {
          await raiseSecurityAlert(db, {
            kind: 'blocked_wallet',
            title: 'Blocked wallet payout stopped',
            message: `Payout for ${row.email || row.firebase_uid || 'unknown'} was stopped because the wallet ${wallet} is blocked.`,
            severity: 'high',
            uid: row.firebase_uid ?? null,
            email: row.email ?? null,
            details: { withdrawal_id: withdrawalId, wallet: wallet || null, amount_php: row.amount_php ?? null },
          });
          throw new Error('wallet_blocked');
        }
        if (!SOL_ADDRESS_RE.test(wallet)) throw new Error('invalid_wallet');
        const amountSol = Number(row.amount_sol);
        if (!Number.isFinite(amountSol) || amountSol <= 0) throw new Error('invalid_amount');
        const recipient = new PublicKey(wallet);
        const lamports = Math.round(amountSol * LAMPORTS_PER_SOL);
        const { network, rpcUrl } = rpcForNetwork(row.payout_network);
        const connection = new Connection(rpcUrl, 'confirmed');

        const hotBalance = await connection.getBalance(sender.publicKey, 'confirmed');
        if (hotBalance < lamports + 5000) throw new Error('hot_wallet_insufficient');

        const signature = await sendSol(sender, recipient, lamports, connection);

        // Network fee of this transaction, in SOL and in pesos.
        // Falls back to the base fee (5000 lamports) if the fee cannot be read.
        let feeLamports = 5000;
        try {
          const txInfo = await connection.getTransaction(signature, {
            maxSupportedTransactionVersion: 0,
            commitment: 'confirmed',
          });
          const fetchedFee = Number(txInfo?.meta?.fee);
          if (Number.isFinite(fetchedFee) && fetchedFee > 0) feeLamports = fetchedFee;
        } catch (feeError) {
          console.error('Could not read fee for', withdrawalId, signature, feeError);
        }
        const feeSol = Math.round((feeLamports / LAMPORTS_PER_SOL) * 1e9) / 1e9;
        const rowRate = Number(row.sol_php_rate);
        const feePhp = Number.isFinite(rowRate) && rowRate > 0
          ? Math.round(feeSol * rowRate * 10000) / 10000
          : null;

        const { error: completeError } = await db.rpc('complete_solana_payout', {
          p_id: withdrawalId,
          p_tx_signature: signature,
          p_fee_sol: feeSol,
          p_fee_php: feePhp,
        });
        if (completeError) {
          console.error('Solana payout sent but status update failed:', withdrawalId, signature, completeError.message);
          results.push({ id: withdrawalId, status: 'completed', txSignature: signature, feeSol, feePhp, statusUpdateError: completeError.message });
        } else {
          results.push({ id: withdrawalId, status: 'completed', txSignature: signature, network, feeSol, feePhp });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('Solana payout failed:', withdrawalId, message);
        await db.rpc('fail_solana_payout', { p_id: withdrawalId, p_error: message });
        results.push({ id: withdrawalId, status: 'failed', error: message });
      }
    }

    return json({ ok: true, processed: results.length, results });
  }

  // ---- Player request: create a pending SOL payout ----
  const authHeader = req.headers.get('Authorization') || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) return json({ error: 'missing_token' }, 401);

  const firebaseApiKey = Deno.env.get('FIREBASE_WEB_API_KEY');
  if (!firebaseApiKey) return json({ error: 'server_misconfigured' }, 500);

  const user = await verifyFirebaseToken(idToken, firebaseApiKey);
  if (!user) return json({ error: 'unauthorized' }, 401);

  const clientIp = getClientIp(req);
  const country = clientIp ? await lookupCountry(clientIp) : '';
  if (!isAllowedEmail(user.email)) {
    await raiseSecurityAlert(db, {
      kind: 'non_gmail_payout',
      title: 'Non-Gmail payout blocked',
      message: `${user.email || 'No email'} tried to request a SOL payout.`,
      severity: 'high',
      uid: user.localId,
      email: user.email ?? null,
      ip: clientIp,
      country,
      details: { walletAddress: String(body.walletAddress || '') || null, amountPhp: body.amountPhp ?? null },
    });
    return json({ error: 'email_not_allowed' }, 403);
  }
  if (await isBlockedEmail(db, user.email)) {
    await raiseSecurityAlert(db, {
      kind: 'blocked_account',
      title: 'Blocked email blocked',
      message: `${user.email || 'No email'} tried to request a SOL payout while blocked.`,
      severity: 'high',
      uid: user.localId,
      email: user.email ?? null,
      ip: clientIp,
      country,
      details: { walletAddress: String(body.walletAddress || '') || null, amountPhp: body.amountPhp ?? null },
    });
    return json({ error: 'account_blocked' }, 403);
  }
  try {
    await db.rpc('touch_user_access', { p_uid: user.localId, p_ip: clientIp || null, p_country: country || null });
  } catch (_error) {}

  const wallet = String(body.walletAddress || '').trim();
  if (!SOL_ADDRESS_RE.test(wallet)) return json({ error: 'invalid_wallet' }, 400);
  if (await isBlockedWallet(db, wallet)) {
    await raiseSecurityAlert(db, {
      kind: 'blocked_wallet',
      title: 'Blocked wallet blocked',
      message: `${user.email || 'No email'} tried to request a SOL payout to blocked wallet ${wallet}.`,
      severity: 'high',
      uid: user.localId,
      email: user.email ?? null,
      ip: clientIp,
      country,
      details: { wallet, amountPhp: body.amountPhp ?? null },
    });
    return json({ error: 'wallet_blocked' }, 403);
  }

  const sender = loadHotWallet();
  if (!sender) return json({ error: 'solana_not_configured' }, 500);

  const rate = await getSolPhpRate();
  if (rate === null) return json({ error: 'rate_unavailable' }, 503);
  const solPhpRate = Math.round(rate * 10000) / 10000;

  // The player enters pesos. "amountSol" is still accepted for old page
  // versions that sent SOL directly.
  const hasPhp = body.amountPhp !== undefined && body.amountPhp !== null;
  let amountPhp: number;
  if (hasPhp) {
    const php = Number(body.amountPhp);
    if (!Number.isFinite(php) || php <= 0) return json({ error: 'invalid_amount' }, 400);
    if (php < MIN_WITHDRAWAL_PHP) {
      return json({ error: 'minimum_withdrawal', minimum: MIN_WITHDRAWAL_PHP }, 400);
    }
    amountPhp = Math.round(php * 100) / 100;
  } else {
    const sol = Number(body.amountSol);
    if (!Number.isFinite(sol) || sol <= 0) return json({ error: 'invalid_amount' }, 400);
    amountPhp = Math.round(sol * solPhpRate * 100) / 100;
  }

  // Convert pesos to SOL with the live rate. This is the amount sent.
  const amountSol = Math.round((amountPhp / solPhpRate) * 1e8) / 1e8;

  const maxPerTx = envNumber('SOL_MAX_PER_TX', 0.5);
  const maxDaily = envNumber('SOL_DAILY_MAX', 2);
  if (maxPerTx > 0 && amountSol > maxPerTx) {
    return json({ error: 'max_tx_exceeded', maxPerTxSol: maxPerTx, solPhpRate }, 400);
  }

  const { network, rpcUrl } = rpcForNetwork(null);
  const connection = new Connection(rpcUrl, 'confirmed');

  let recipient: PublicKey;
  try {
    recipient = new PublicKey(wallet);
  } catch (_error) {
    return json({ error: 'invalid_wallet' }, 400);
  }

  const lamports = Math.round(amountSol * LAMPORTS_PER_SOL);

  // Check the hot wallet before touching the player's balance.
  try {
    const hotBalance = await connection.getBalance(sender.publicKey, 'confirmed');
    if (hotBalance < lamports + 5000) {
      return json({ error: 'hot_wallet_insufficient' }, 503);
    }
  } catch (error) {
    console.error('Hot wallet balance check failed:', error);
    return json({ error: 'rpc_unavailable' }, 503);
  }

  // Atomically: check limits, deduct the PHP balance, insert a "pending" row.
  // Under 150 PHP it is sent after 20 seconds. 150 PHP and up is held for admin review.
  const { data: locked, error: lockError } = await db.rpc('lock_solana_payout', {
    p_uid: user.localId,
    p_email: user.email ?? null,
    p_wallet: wallet,
    p_amount_sol: amountSol,
    p_sol_php_rate: solPhpRate,
    p_min_php: MIN_WITHDRAWAL_PHP,
    p_max_tx_sol: maxPerTx,
    p_daily_max_sol: maxDaily,
    p_network: network,
  });

  if (lockError) {
    const message = lockError.message || '';
    if (message.includes('account_blocked')) return json({ error: 'account_blocked' }, 403);
    if (message.includes('wallet_blocked')) return json({ error: 'wallet_blocked' }, 403);
    if (message.includes('invalid_wallet')) return json({ error: 'invalid_wallet' }, 400);
    if (message.includes('invalid_amount')) return json({ error: 'invalid_amount' }, 400);
    if (message.includes('rate_unavailable')) return json({ error: 'rate_unavailable' }, 503);
    if (message.includes('max_tx_exceeded')) {
      return json({ error: 'max_tx_exceeded', maxPerTxSol: maxPerTx }, 400);
    }
    if (message.includes('minimum_withdrawal')) {
      return json({ error: 'minimum_withdrawal', minimum: MIN_WITHDRAWAL_PHP }, 400);
    }
    if (message.includes('daily_limit_exceeded')) {
      return json({ error: 'daily_limit_exceeded', maxDailySol: maxDaily }, 400);
    }
    if (message.includes('insufficient_balance')) {
      return json({ error: 'insufficient_balance' }, 400);
    }
    return json({ error: 'lock_failed', detail: message }, 500);
  }

  const info = (locked || {}) as {
    id?: string;
    amountPhp?: number;
    amountSol?: number;
    solPhpRate?: number;
    balancePhp?: number;
    manualReview?: boolean;
    sendAfter?: string | null;
  };
  const withdrawalId = String(info.id || '');
  if (!withdrawalId) return json({ error: 'lock_failed', detail: 'missing withdrawal id' }, 500);
  try {
    await db.from('withdrawals').update({ ip_address: clientIp || null, country: country || null }).eq('id', withdrawalId);
  } catch (_error) {}
  const manualReview = info.manualReview === true || amountPhp >= MANUAL_REVIEW_PHP;

  return json({
    ok: true,
    withdrawalId,
    status: 'pending',
    manualReview,
    sendAfter: info.sendAfter ?? null,
    amountSol: Number(info.amountSol ?? amountSol),
    amountPhp: Number(info.amountPhp ?? amountPhp),
    solPhpRate,
    network,
    balancePhp: Number(info.balancePhp ?? 0),
    message: manualReview
      ? 'Withdrawal request sent. It is held for admin review.'
      : 'Withdrawal request sent. Your SOL will be sent shortly. If many requests arrive at once, they are sent in order.',
  });
});

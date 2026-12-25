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
    const [usersRes, withdrawalsRes, announcementsRes] = await Promise.all([
      db
        .from('balances')
        .select('firebase_uid, email, balance_php, total_points, flappy_best, flappy_best_at, updated_at')
        .order('updated_at', { ascending: false })
        .limit(1000),
      db
        .from('withdrawals')
        .select('id, firebase_uid, user_id, email, amount_php, amount_sol, sol_php_rate, asset, payment_method, account_number, wallet_address, status, reference_number, admin_note, tx_signature, payout_network, payout_error, send_after, manual_review, created_at, reviewed_at')
        .order('created_at', { ascending: false })
        .limit(500),
      db
        .from('announcements')
        .select('id, title, message, created_at')
        .order('created_at', { ascending: false })
        .limit(20),
    ]);

    if (usersRes.error) return json({ error: 'users_failed', detail: usersRes.error.message }, 500);
    if (withdrawalsRes.error) {
      return json({ error: 'withdrawals_failed', detail: withdrawalsRes.error.message }, 500);
    }

    return json({
      users: usersRes.data ?? [],
      withdrawals: withdrawalsRes.data ?? [],
      announcements: announcementsRes.error ? [] : (announcementsRes.data ?? []),
      serverTime: new Date().toISOString(),
    });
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

  return json({ error: 'invalid_action' }, 400);
});

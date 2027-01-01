# Supabase balance setup

The app keeps **Firebase** for login and profile. **Supabase** stores the player balance.
Both run at the same time. Supabase free tier is enough for this.

## Current status
Steps 1 to 3 are already done on project `lfvsxfwwhmvqisyrvczw`:
- All tables and functions from `supabase/schema.sql` exist (RLS on, no policies).
- The `balance`, `withdraw` and `admin` functions are deployed with `--no-verify-jwt`.
- Secret `FIREBASE_WEB_API_KEY` is set.
- `SUPABASE_URL` and `SUPABASE_ANON_KEY` are filled in `index.html` and `admin.html`.

Steps 1 to 4 below are for a new project, or for a re-deploy.

## 1. Create the project
1. Sign up at https://supabase.com and create a project. Save the database password.
2. Open **SQL Editor → New query**, paste all of `supabase/schema.sql`, and run it.
   This creates the `balances` table and the `credit_balance` function.

## 2. Add the server secret
Edge Functions → **Secrets** → add:

| Name | Value |
| --- | --- |
| `FIREBASE_WEB_API_KEY` | the `apiKey` value from `firebaseConfig` inside `index.html` |

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are added by Supabase itself.
Never put the service role key in `index.html`.

## 3. Deploy the balance function
Install the Supabase CLI, then from the project folder:

```bash
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase functions deploy balance --no-verify-jwt
```

`--no-verify-jwt` is required. The function checks a **Firebase** ID token, not a Supabase one.

## 4. Fill in the two values in index.html
Find `SUPABASE_URL` and `SUPABASE_ANON_KEY` near the top of the main script, and set them
from Supabase **Project Settings → API**:

```js
const SUPABASE_URL = 'https://YOUR_PROJECT_REF.supabase.co';
const SUPABASE_ANON_KEY = 'YOUR_ANON_PUBLIC_KEY';
```

Until these are filled, the app still runs. The balance stays at ₱0 and no error shows.

## 5. Check it
1. Sign in with a verified account.
2. Play Flappy or the Piano game until the round ends.
3. A toast shows the amount added. Reload the page — the balance comes back from Supabase.
4. In Supabase **Table Editor → balances**, one row should exist per player.

## 6. Admin panel and withdrawals
`admin.html` shows live users and withdrawal requests from the same Supabase project.
Only the admin email can open it.

1. Run `supabase/schema.sql` again in **SQL Editor**. It adds the `withdrawals` table and two functions.
2. Optional: add `ADMIN_EMAIL` in **Edge Functions → Secrets** to use a different admin email.
   The default is `apostolicjoemerlucero22@gmail.com`. `FIREBASE_WEB_API_KEY` is already set.
3. Deploy the two new functions. `--no-verify-jwt` is needed because they check the Firebase token themselves:

```bash
supabase functions deploy withdraw --no-verify-jwt
supabase functions deploy admin --no-verify-jwt
```

4. Sign in at `index.html` with the admin email. The site sends you to `admin.html`.
   Other accounts stay on the player dashboard and cannot open the admin panel.

### How a withdrawal works
- Every new account starts with a **₱0.00** balance. There is no free balance.
- The player opens **Withdraw** in `index.html`, picks a channel (GCash, Maya, Bank Transfer or **Solana (SOL)**), enters an amount and an account number or wallet address.
- For **Solana (SOL)** the player enters the amount in pesos and gives a SOL wallet address. The `auto-payout-solana` function converts it to SOL with the live SOL/PHP rate (CoinGecko), takes the PHP value off the balance, and sends the SOL. Minimum is ₱5.
- Optional: add `SOL_PHP_RATE` in **Edge Functions → Secrets** as a fixed SOL price in PHP. It is used only when the live rate cannot be read.
- The `withdraw` function checks the Firebase token, then takes the amount off the balance at once and saves a **Pending** request.
- Run `supabase/schema.sql` again after this update, then redeploy `withdraw` and `admin` (the same commands below).
- `admin.html` shows the request with the email, user ID, amount, channel, account number and time.
- **Approve** marks it **Success** and asks for the payout reference number.
- **Reject** returns the amount to the player's balance.
- A request can be reviewed only once. This is enforced inside `review_withdrawal`.

### Automatic Solana (SOL) payout (Devnet first)
SOL withdrawals now pay out automatically through the `auto-payout-solana` Edge Function.
Devnet is the default network, so you can test without real money. The hot wallet private key
stays in Supabase Secrets and is never sent to the browser.

1. Run `supabase/schema.sql` again in **SQL Editor**. This adds the columns `user_id`,
   `wallet_address`, `tx_signature`, `payout_error` and `payout_network`, adds the statuses
   `processing`, `completed` and `failed`, and creates the functions `lock_solana_payout`,
   `complete_solana_payout` and `fail_solana_payout`.
2. Make a hot wallet for the test (do not commit this file):

```bash
solana-keygen new -o hot-wallet.json --no-bip39-passphrase
solana-keygen pubkey hot-wallet.json
```

   Fund the hot wallet on Devnet. Use the faucet at https://faucet.solana.com, or:

```bash
solana airdrop 2 YOUR_HOT_WALLET_ADDRESS --url devnet
```

3. Add the secrets. You can use the CLI (linked project):

```bash
supabase secrets set \
  SOLANA_PRIVATE_KEY="$(cat hot-wallet.json)" \
  SOLANA_NETWORK=devnet \
  SOL_MAX_PER_TX=0.5 \
  SOL_DAILY_MAX=2 \
  --project-ref lfvsxfwwhmvqisyrvczw
```

   Or use **Dashboard → Edge Functions → Secrets** and add the same names.
   `FIREBASE_WEB_API_KEY` is already set. `SOLANA_PRIVATE_KEY` accepts the JSON array from
   `solana-keygen` or a base58 secret key. Optional: `SOLANA_RPC_URL` (custom RPC),
   `SOL_PHP_RATE` (fixed SOL price in PHP if the live rate fails).
4. Deploy the function, then redeploy the others (they show the new fields and statuses):

```bash
supabase functions deploy auto-payout-solana --no-verify-jwt --project-ref lfvsxfwwhmvqisyrvczw
supabase functions deploy withdraw --no-verify-jwt --project-ref lfvsxfwwhmvqisyrvczw
supabase functions deploy admin --no-verify-jwt --project-ref lfvsxfwwhmvqisyrvczw
supabase functions deploy balance --no-verify-jwt --project-ref lfvsxfwwhmvqisyrvczw
```

   `--no-verify-jwt` is needed because the function checks the Firebase token itself.
5. Test on Devnet: use a player account with at least ₱5 balance. Open **Withdraw**,
   pick **Solana (SOL)**, enter a Devnet wallet address and an amount, and submit. The
   request is saved as **Pending**. Under ₱150, the SOL is sent about 20 seconds later by
   the worker. ₱150 and up is held for the admin (`manual_review`); the admin taps
   **Approve SOL Payout** in the admin panel, then the worker sends it. The history shows
   **Success** with the transaction signature. Open the signature on `explorer.solana.com`
   (it adds `?cluster=devnet`).
   The worker runs from pg_cron every 20 seconds (up to 20 due payouts per run, sent in order; timeout 120000 ms so a queue can finish).
   The `process_pending` action needs the header `x-internal-key` with the service role key, so only the scheduled job can start a payout run. The job SQL is at the end of `supabase/schema.sql` (replace `<SERVICE_ROLE_KEY>` and run it in SQL Editor after deploying the function).
   Without this update, the worker returns `403 forbidden` and payouts wait.

How the limits and safety work:
- Only signed-in players with a verified email can call the function.
- `SOL_MAX_PER_TX` is the most SOL in one payout (default `0.5`).
- `SOL_DAILY_MAX` is the most SOL one player can withdraw per day, Manila time (default `2`).
  Completed and processing rows count. Failed rows do not count.
- When the player requests, `lock_solana_payout` locks the player row, checks the limits
  and the balance, takes the PHP value off `balances`, and saves a `pending` row with
  `send_after = now() + 20 seconds` (under ₱150) or `send_after = null` and
  `manual_review = true` (₱150 and up). Two requests at the same time cannot both pass.
- The worker claims due rows with `claim_due_solana_payouts` (locks each row and sets
  `processing`, so the same payout is never sent twice). The admin approves held rows with
  `approve_solana_payout` (sets `send_after = now()`) or rejects them with
  `reject_solana_payout` (returns the pesos to the balance).
- If the send fails, `fail_solana_payout` sets the row to `failed` and returns the amount
  to the balance once. If the send is confirmed, `complete_solana_payout` sets the row to
  `completed` and saves `tx_signature`.
- To move to real SOL later: set `SOLANA_PRIVATE_KEY` to the mainnet wallet, set
  `SOLANA_NETWORK=mainnet-beta`, and fund the hot wallet with SOL. Keep the limits low.
  No redeploy is needed after a secret change.

## How the money is controlled
- `balances` has Row Level Security on and **no policies**. The browser cannot read or write it.
- Only the `balance` function uses the service role key inside the server.
- The function verifies the Firebase ID token with Google, so a player can only reach their own row.
- A round pays `REWARD_PHP_PER_POINT` (0.001) per point, and one call counts at most 5000 points.
- `credit_balance` runs as `SECURITY DEFINER` and is revoked from `anon` and `authenticated`.

### Referrals
- Each player gets one unique referral code. The Referrals tab copies a real link like `.../index.html?ref=PX1234ABCD`.
- When a new account signs up through that link, the referrer is saved on the new account. The bonus is paid only after the invited account verifies its email.
- A successful referral pays the referrer **₱2.00**, once per invited account, after the invited account verifies its email and the system records an app download or app sign-in.
- Run `supabase/schema.sql` again in **SQL Editor** after this update. It adds the `referrals` table, the referral columns and `ensure_referral_code`.
- Deploy the `balance` function again so it accepts `referralCode` and answers the `referrals` action:

### Round proof (score check)
- When a round starts, the page calls the `balance` function with `action: "start_round"`.
  The server signs a token with the round start time and returns it.
- When the round ends, the `credit` call must include that `roundToken`.
  The server checks the token and the real time passed since the start.
- A score faster than a real player can play (Flappy 3 points/second, Piano 8 points/second, plus a small grace margin) is rejected with `score_too_fast` and raises a `credit_rejected` security alert.
- The token is tied to the player and the game, works for one round, and expires after 3 hours.
- Direct API calls without a valid token are rejected with `round_proof_invalid`.

### Referral protection
- A referral bonus is held (and an alert is raised) when the referrer and the invited account used the same IP address (`referral_same_ip`).
- A referrer can get at most 10 paid referrals in 24 hours (`referral_limit`). Held referrals stay Pending for admin review.

## Costs
- Firebase free plan (Spark): no charge. Billing starts only if you move to Blaze.
- Supabase free tier: one project, enough for a small app. It pauses after a week of no use.

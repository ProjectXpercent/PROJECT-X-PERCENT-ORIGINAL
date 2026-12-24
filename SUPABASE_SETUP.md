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
- Every new account starts with a **₱0.00** balance. There is no welcome bonus.
- The player opens **Withdraw** in `index.html`, picks a channel (GCash, Maya, Bank Transfer or **Solana (SOL)**), enters an amount and an account number or wallet address.
- For **Solana (SOL)** the player enters the amount in SOL and gives a SOL wallet address. The `withdraw` function converts it to PHP with the live SOL/PHP rate (CoinGecko), takes the PHP value off the balance, and saves the SOL amount and the rate used. Minimum is ₱100 worth of SOL.
- Optional: add `SOL_PHP_RATE` in **Edge Functions → Secrets** as a fixed SOL price in PHP. It is used only when the live rate cannot be read.
- The `withdraw` function checks the Firebase token, then takes the amount off the balance at once and saves a **Pending** request.
- Run `supabase/schema.sql` again after this update, then redeploy `withdraw` and `admin` (the same commands below).
- `admin.html` shows the request with the email, user ID, amount, channel, account number and time.
- **Approve** marks it **Success** and asks for the payout reference number.
- **Reject** returns the amount to the player's balance.
- A request can be reviewed only once. This is enforced inside `review_withdrawal`.

## How the money is controlled
- `balances` has Row Level Security on and **no policies**. The browser cannot read or write it.
- Only the `balance` function uses the service role key inside the server.
- The function verifies the Firebase ID token with Google, so a player can only reach their own row.
- A round pays `REWARD_PHP_PER_POINT` (0.001) per point, and one call counts at most 5000 points.
- `credit_balance` runs as `SECURITY DEFINER` and is revoked from `anon` and `authenticated`.

### Referrals
- Each player gets one unique referral code. The Referrals tab copies a real link like `.../index.html?ref=PX1234ABCD`.
- When a new account signs up through that link, the referrer is saved on the new account. The bonus is paid only after the invited account verifies its email.
- A successful referral pays the referrer **₱2.00**, once per invited account.
- Run `supabase/schema.sql` again in **SQL Editor** after this update. It adds the `referrals` table, the referral columns and `ensure_referral_code`.
- Deploy the `balance` function again so it accepts `referralCode` and answers the `referrals` action:

### Known limit
The browser sends the score, and a player can change the score in the browser console.
The cap limits the damage, but it is not proof. For real payouts, check every score on the
server (replay the game on the server, or use a signed game seed) before you allow withdrawal.

## Costs
- Firebase free plan (Spark): no charge. Billing starts only if you move to Blaze.
- Supabase free tier: one project, enough for a small app. It pauses after a week of no use.

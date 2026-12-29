#!/usr/bin/env bash
# Deploy the Supabase side of PROJECT X PERCENT.
# Needs SUPABASE_ACCESS_TOKEN in the environment.
set -euo pipefail

REF="lfvsxfwwhmvqisyrvczw"
TOKEN="${SUPABASE_ACCESS_TOKEN:?SUPABASE_ACCESS_TOKEN is not set}"
FIREBASE_WEB_API_KEY="AIzaSyBeu3Ggwqu5IAPz8alXl-NR3ohmVk-ABQA"

echo "== 1. Apply schema.sql"
jq -Rs '{query: .}' supabase/schema.sql > /tmp/schema-body.json
curl -sS -X POST "https://api.supabase.com/v1/projects/$REF/database/query" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  --data @/tmp/schema-body.json
echo

echo "== 2. Set FIREBASE_WEB_API_KEY secret"
curl -sS -X POST "https://api.supabase.com/v1/projects/$REF/secrets" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  --data "[{\"name\":\"FIREBASE_WEB_API_KEY\",\"value\":\"$FIREBASE_WEB_API_KEY\"}]"
echo

echo "== 3. Deploy functions"
npx -y supabase@latest functions deploy balance --no-verify-jwt --project-ref "$REF" --yes
npx -y supabase@latest functions deploy withdraw --no-verify-jwt --project-ref "$REF" --yes
npx -y supabase@latest functions deploy admin --no-verify-jwt --project-ref "$REF" --yes
npx -y supabase@latest functions deploy auto-payout-solana --no-verify-jwt --project-ref "$REF" --yes
npx -y supabase@latest functions deploy ai-chat --no-verify-jwt --project-ref "$REF" --yes
npx -y supabase@latest functions deploy scam-check --no-verify-jwt --project-ref "$REF" --yes

echo "== 4. Smoke test (expect 401 missing_token)"
for f in admin withdraw auto-payout-solana; do
  code=$(curl -sS -m 30 -o "/tmp/$f.out" -w '%{http_code}' \
    -X POST "https://$REF.supabase.co/functions/v1/$f" \
    -H 'Content-Type: application/json' \
    -H "apikey: sb_publishable_B54CtV5uEU92bET9iT7SMA_oFITEVys" \
    -d '{"action":"overview"}')
  echo "$f -> $code $(head -c 200 "/tmp/$f.out")"
done

echo "== 5. Check withdrawals table"
jq -n '{query: "select count(*) as n from public.withdrawals;"}' > /tmp/count-body.json
curl -sS -X POST "https://api.supabase.com/v1/projects/$REF/database/query" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  --data @/tmp/count-body.json
echo

# Firebase setup

1. In Firebase Console, open **Authentication → Sign-in method** and enable **Email/Password** and **Google**.
2. In Google provider settings, choose a support email and save.
3. Create a **Cloud Firestore** database.
4. Publish the rules in `firestore.rules` from **Firestore Database → Rules**.
5. Add `projectxpercent.github.io` and any custom website domain under **Authentication → Settings → Authorized domains**.
5a. Also open [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials) and edit the **Web client** (ID ends in `apps.googleusercontent.com`). Add the same site to **Authorized JavaScript origins**, with the scheme and no path: `https://projectxpercent.github.io`. Without this, Google sign-in stops on **Error 400: origin_mismatch**. Changes take about 5 minutes to apply.
6. Register a test account. Firebase sends an email verification link; verify it and choose **I've verified** in the app. Alternatively, choose **Continue with Google** to sign in with a Google account.

The browser app stores only the signed-in user's profile, preferences, and game scores in `users/{uid}`. Firestore rules do not allow client-written balances or withdrawal records.

The player balance is stored in Supabase and written only by the `balance` Edge Function. See `SUPABASE_SETUP.md`. Withdrawals go through the `withdraw` Edge Function and are reviewed in `admin.html` through the `admin` Edge Function; do not move payout logic into the browser.

The Firebase web configuration in `index.html` is public client configuration, not a service-account credential. Restrict its API key to the required Firebase APIs and your deployed website domains in Google Cloud Console.

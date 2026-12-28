# Login setup (frontend users)

This guide sets up the login wall in front of the player: who may listen, and how
they sign in. It is separate from the admin login of `/settings`, which stays
exactly as it is (the admin screen is never behind this wall, and an admin
session does not open the player).

Everything is configured in **Settings → Users & login**. Nothing goes in `.env`
except `TRUST_PROXY_HOPS` (see step 1). The Google and Microsoft client secrets
are stored in the database (`app_config`), write-only, and left out of both
backup downloads. One more variable exists but is **test-only and off by
default**: `AUTH_ALLOW_DISCOVERY_OVERRIDE=1`, set only by
`docker-compose.e2e.yml` so the e2e test can point OIDC discovery at a mock
identity provider. Never set it in production; without it the stored override
values are ignored.

Sign-in methods:

- **Email + password** (local account). The admin sets the password; the user
  can change it from the account menu in the player. There is no email sending,
  no reset link and no self-registration.
- **Google** (any Google account with a verified email address).
- **Microsoft** (personal Outlook/Hotmail/Live accounts, and work/school
  accounts from tenants you allow explicitly).

## Values you need

| | Production | Local test stack |
|---|---|---|
| Public base URL | `https://logger.dennisflix.nl` | `http://localhost:9703` |
| Google redirect URI | `https://logger.dennisflix.nl/auth/app/oidc/google/callback` | `http://localhost:9703/auth/app/oidc/google/callback` |
| Microsoft redirect URI | `https://logger.dennisflix.nl/auth/app/oidc/microsoft/callback` | `http://localhost:9703/auth/app/oidc/microsoft/callback` |
| `TRUST_PROXY_HOPS` | `2` (TLS proxy → frontend nginx → api) | `1` (default) |

The Settings screen shows the exact redirect URI for each provider with a copy
button once the public base URL is saved. Register exactly that string; a
trailing slash or `http` instead of `https` makes the provider refuse the
sign-in.

## 1. Production prerequisites

Production runs behind Nginx Proxy Manager (TLS) → the frontend nginx container
→ the api.

1. In the server's `.env` add `TRUST_PROXY_HOPS=2`, then recreate the api
   (`docker compose up -d api`). The api logs `auth: trust proxy hops = 2` at
   boot. With the wrong value every visitor shares the proxy's IP, so the
   per-IP rate limit becomes global, and the `Secure` cookie flag falls back to
   the wrong scheme when no base URL is set.
2. In Nginx Proxy Manager keep **Force SSL** ON and **Cache Assets** OFF (audio
   and video are login-gated and must not be cached by a shared proxy).
3. The TLS proxy must either preserve the `Host` header or send
   `X-Forwarded-Host` (NPM does both by default). Otherwise the admin can only
   save the login settings while browsing on the host port
   (`http://<server>:9703`).
4. Note on logs: the frontend nginx does not write access-log lines for
   `/auth/app/oidc/*` (the callback URL carries a single-use `code` and
   `state`). If your TLS proxy keeps access logs, it will still log them; the
   values are useless after one use, but you can switch that log off for the
   path if you prefer.

## 2. Google (Google Cloud OAuth web client)

1. Open <https://console.cloud.google.com/> and create (or pick) a project, for
   example "Radiologger".
2. **APIs & Services → OAuth consent screen** (also called "Google Auth
   Platform → Branding"):
   - User type: **External**.
   - App name, support email and developer contact: your own.
   - Scopes: add `openid`, `.../auth/userinfo.email` and
     `.../auth/userinfo.profile` (the defaults "email", "profile", "openid").
   - Publishing status: while the app is "Testing", only the test users you list
     can sign in. Add yourself (and the people you invite) as test users, or
     press **Publish app**. These scopes need no Google verification.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**.
   - Name: e.g. "Radiologger production".
   - Authorized JavaScript origins: leave empty (not needed).
   - **Authorized redirect URIs**: the Google redirect URI from the table above.
     For local testing add the `http://localhost:9703/...` URI too (Google
     allows `http` only for `localhost`).
4. Copy the **Client ID** (`…apps.googleusercontent.com`) and the **Client
   secret**. Treat the secret like a password: never paste it in chat or commit
   it. If it leaks, create a new secret in Google Cloud, paste it in Settings,
   save, and delete the old one.
5. In Settings → Users & login → Sign-in providers → Google: paste both, press
   **Save Google**, then switch the Google toggle on.

Google accounts are accepted only when Google says the email address is
verified.

## 3. Microsoft (Entra ID app registration)

1. Open <https://entra.microsoft.com/> (or the Azure portal) → **Identity →
   Applications → App registrations → New registration**.
2. Name: e.g. "Radiologger".
3. **Supported account types**: choose **"Accounts in any organizational
   directory and personal Microsoft accounts"** (multitenant + personal). This is
   what lets Outlook.com/Hotmail/Live users sign in.
4. **Redirect URI**: platform **Web**, value = the Microsoft redirect URI from
   the table above. For local testing add the `http://localhost:9703/...` URI
   as a second Web redirect URI under **Authentication** afterwards.
5. Register, then copy the **Application (client) ID** from the Overview page.
6. **Certificates & secrets → Client secrets → New client secret**. Copy the
   **Value** (not the Secret ID) right away; it is shown only once. Note the
   expiry date and put a reminder in your calendar to replace it.
7. **Token configuration → Add optional claim → ID token**: add `email`. For
   work/school accounts also add `xms_edov` (it tells the app whether the email
   domain is verified by the tenant). If the portal asks to add the Microsoft
   Graph `email` permission, accept.
8. **API permissions**: the default `User.Read` is enough; make sure `openid`,
   `email` and `profile` are present (they are added with the claim above).
9. In Settings → Users & login → Microsoft: paste the client ID and the secret
   value. **Accounts**: keep "Personal and allowed work/school accounts"
   (tenant `common`) unless you want to restrict it. The other choices are
   "Personal Microsoft accounts only" (`consumers`), "Allowed work/school
   accounts only" (`organizations`) and "One specific tenant (GUID)". The app
   registration's supported account types must match the choice.
10. **Work/school accounts** only get in when their tenant is listed under
    "Allowed work/school tenant IDs" (the tenant's Directory ID, a GUID; you see
    it on the tenant's Entra overview page). With an empty list only personal
    Microsoft accounts can sign in. For listed tenants the email is used only if
    `xms_edov` says the domain is verified, or the domain is in "Allowed email
    domains". This is deliberate: an admin of any Entra tenant can put any email
    address on an account, so the app does not trust Microsoft email claims from
    arbitrary tenants.
11. Save, then switch the Microsoft toggle on.

## 4. Who may sign in

- **Add users in advance** (Users → Add user): email, optional name, optional
  password. Someone added in advance can sign in with Google or Microsoft using
  that email address straight away; their Google/Microsoft account is linked at
  the first sign-in and from then on that link (not the email) identifies them.
  Without a password they can only use Google/Microsoft.
- **Allowed email domains**: anyone who signs in with a verified address on one
  of these domains gets in without approval.
- **Everyone else** who signs in with Google/Microsoft lands on "waiting for
  approval". They show up first in the Users list (and as a count on the tab);
  press **Approve** or **Deny**. The waiting list holds at most 200 people; when
  it is full a yellow banner appears and new strangers are turned away until you
  clean it up.
- **Block** ends all sessions of that user immediately; they are rejected on
  their next request (including audio and video).
- Email matching ignores upper/lower case.

## 5. Rollout order (do this once)

1. Deploy. The master switch "Require login for the player" is **off** after an
   upgrade, so nothing changes for listeners yet. A yellow banner on the
   Settings page reminds you that login is off.
2. Settings → Users & login → General: set the **public base URL** and save.
3. Add **yourself** as a user (with a password, and/or your Google/Microsoft
   address).
4. Optional: set up Google and/or Microsoft (sections 2 and 3).
5. Open the player in a **private window**, sign in, and check that a recording
   plays (also the current hour).
6. Turn on **Require login for the player**. If no user is active yet, the
   screen asks you to confirm first.
7. Rollback: switch it off again. Nothing else needs undoing. (Emergency without
   the UI: `DELETE FROM app_config WHERE key='auth_require_login';` in `app.db`.)

One behaviour change even while the switch is off: nginx now asks the api about
every `/audio/` and `/video/` request, so playback needs a running api (when the api is
down, both return HTTP 500 instead of playing).

## 6. Local accounts

- Passwords need at least 8 characters (max 128) and are stored as argon2id
  hashes.
- The admin sets or resets a password from the user's row menu (**Generate**
  creates a random one). A reset signs that user out everywhere.
- The user changes their own password from the account menu in the player
  header; that signs out their other devices.
- After 5 wrong passwords from the same IP for one email, that IP is locked for
  that email for 15 minutes; 20 failures from one IP lock that IP for all
  emails. The real user on another network is not locked out.

Locked out of the player? The admin screen (`/settings`) never uses this login,
so you can always sign in there with the admin account and fix the user list or
switch the master switch off.

## 7. Sessions and cookies

- "Stay signed in for (days)" (default 30, 1..90): each visit extends the
  session; 90 days after sign-in it always ends.
- Cookie `als_user` (HttpOnly, SameSite=Lax, `Secure` when the base URL is
  https). The admin keeps its own `connect.sid` cookie.

## 8. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Google: "Error 400: redirect_uri_mismatch" | The redirect URI in Google Cloud differs from the one in Settings (check http/https, port, trailing slash). |
| Google: "Access blocked: app has not completed verification" or only some people can sign in | The consent screen is still in "Testing"; add the person as a test user or publish the app. |
| Microsoft: "AADSTS50011: redirect URI mismatch" | Add the exact URI under Authentication → Web. |
| Microsoft: "AADSTS700016" / app not found | The client ID is wrong, or the registration is single-tenant; choose multitenant + personal accounts. |
| Microsoft: "AADSTS7000215: invalid client secret" | You pasted the Secret ID instead of the Value, or the secret expired; create a new one. |
| Sign-in ends on "This account can't be used here" | Not on the list and not allowed: for Google the email was not verified; for Microsoft a work/school tenant that is not in the allowed tenant list, or no `email` claim (add the optional claim). Add the address in advance or allow the tenant/domain. |
| Sign-in ends on "Sign-in didn't work" | Usually wrong client secret or clock skew on the server; the api log has a line `auth: oidc callback failed provider=... class=...` with the reason class (never the token). |
| "Waiting for approval" | Expected for unknown accounts; approve them in Settings. |
| Provider buttons do not appear on the login page | The provider is off, or the client ID, secret or public base URL is missing. |
| Saving the login settings gives "bad_origin" | The TLS proxy rewrites `Host` without `X-Forwarded-Host`; set the base URL once via `http://<server>:9703`, or fix the proxy. |
| Audio or video returns 500 | The api is down or restarting (the wall fails closed); check `docker compose ps`. |
| Everybody is rate limited at once | `TRUST_PROXY_HOPS` is too low (all clients share the proxy IP). |

## 9. Manual check with the real providers

Agents and the automated tests use a mock identity provider; the real Google and
Microsoft consent screens can only be tested by you:

- [ ] Google: sign in with a pre-added Gmail address → player opens.
- [ ] Google: sign in with an unknown address → "waiting for approval" → approve
      in Settings → sign in again → player opens.
- [ ] Microsoft personal account (outlook.com/hotmail.com) → player opens when
      the address was added in advance.
- [ ] Microsoft work/school account from a tenant that is not allowed → "This
      account can't be used here", and no entry in the waiting list.
- [ ] Block a signed-in user → their next track load fails and the login page
      appears.
- [ ] Sign out → login page; the browser back button does not reopen the player.

## Technical notes

- OIDC authorization-code flow with PKCE (S256), `state`, `nonce` and a
  browser-binding cookie (`als_oidc`); ID tokens are verified with
  [`jose`](https://github.com/panva/jose) 6.3.1 (RS256 only, issuer, audience,
  expiry, nonce). Discovery endpoints are pinned to `accounts.google.com` /
  `googleapis.com` and `login.microsoftonline.com`.
- Client secrets live in `app_config` like the Telegram token. They are never
  shown again, never logged, and are left out of both backup downloads; after
  restoring a backup, enter them again.

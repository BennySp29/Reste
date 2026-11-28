# Reste — Shared Household Budget Planner PWA

**Reste** is an installable Progressive Web App (PWA) for couples and households to manage joint bills, proportional cost splits, spending pots, prepayments, private personal finances, and disposable income (*"Reste"*), with real-time live sync and permanent Supabase PostgreSQL storage.

## Key Features
- **iOS & Android Home Screen App**: Configured with the `Reste` name (`manifest.json`, `apple-mobile-web-app-title`), custom emerald-gold "R." icon (`apple-touch-icon.png` 180×180 opaque, Android standard & maskable `192×192` / `512×512`, `icon.svg`), edge-to-edge full-screen safe-area layout, and automatic over-the-air Service Worker cache updates (`sw.js`) without needing to re-add to the Home Screen.
- **Accounts, Password Reset & Breach Protection**: Create an account with username/email + password (checked privately via k-anonymity HaveIBeenPwned breach protection), reset forgotten passwords by email (`Forgot password?` / recovery email settings), create a household to receive a 6-character share code, share it so both partners edit the same live budget, and optionally lock new joins once both partners are connected.
- **Instant Live Sync & Offline Queue**: Powered by Supabase Realtime (`postgres_changes` + Broadcast + Presence) with automatic JWT refresh for long-lived mobile sessions and a local offline mutation queue so updates always stay in sync.
- **Interactive Split Slider (Protected) & Auto £50 Transfers**: Tap **Adjust Split** to scrub the percentage split slider (or choose `50 / 50 Equal` or `Income Match`), preventing accidental drags while scrolling. Each partner's joint bills share automatically rounds up to the nearest `£50` (`Round-Up Extra`) plus any optional `+/-` adjustment to calculate the live Joint Transfer, automatically credited if a partner covers a joint pot purchase from a personal card.
- **Tap-to-Amend Inline Editing, Quick Spend Presets & iPhone `+/−` Controls**: Tap any value pill across Overview, Joint, Spend, or Personal tabs to amend numbers directly in place, log receipts with 1-tap note chips and `Joint Card` / `Partner` toggles, and use dedicated `+`/`−` sign toggles alongside the decimal keypad on iPhone and Android.
- **Next-Month Projection & Auto-Clearing Personal Budgeted Items**: Schedule upcoming bills or pots for next month on Joint and Personal, tap **Next Month →** on Overview to inspect projected Joint/Personal Reste, Transfers, and what's starting or clearing next payday without cluttering the main feed. Personal Budgeted Items auto-clear at month-end; Direct Debits support an **Auto-paid** flag so they stay settled without triggering reminders, and prepayments track renewal due dates and target saved balances. Each partner sees only their own Personal section enforced at the database level via PostgreSQL Row-Level Security (`private.can_access_budget_scope`), plus dismissible notices for any unticked manual items from the previous month.
- **Automatic Payday Rollover, Archive & Insights**: On your household's payday date (e.g. `20th`), Reste automatically archives pot totals and resets budgeted pots to `£0` for the new month, keeping Spend clean while storing Previous Months & Spending Insights under **Household**.
- **Permanent Cloud Persistence & Backups**: All records are saved in Supabase PostgreSQL with RLS. Clearing browser cache or switching devices never loses data, and full JSON/CSV exports & imports are built in.

## Hosting & Running
Reste is a zero-build static PWA (`index.html`, `styles.css`, `app.js`, `budget-engine.js`, `manifest.json`, `sw.js`):
1. **Run locally** with any static file server (e.g. `python -m http.server 8123`), then open `http://localhost:8123`.
2. **Host on GitHub Pages**: `.nojekyll` is included — serve directly from `main`.
3. **Install on iPhone / Android**:
   - **iOS (Safari)**: Open the hosted URL → tap **Share** → **Add to Home Screen** → **Reste**.
   - **Android (Chrome)**: Open the hosted URL → tap **⋮ Menu** → **Install app** / **Add to Home screen** → **Reste**.

# CHASE – GPS Tag starter (Android + iOS)

## Gameplay added
- Start a 2–5 player infection/tag game.
- The first chaser is selected randomly.
- When a chaser confirms a catch, the caught player becomes a chaser too.
- With two players, catching the only runner ends the game automatically.
- The round ends when every player has been caught.

## Setup
1. Create a Supabase project and enable anonymous sign-in.
2. Run `supabase_schema.sql` in the Supabase SQL Editor.
3. Put your Supabase project URL and anon/public key in `App.js`.
4. Run `npm install` and `npx expo install --fix`.
5. Use a development build on physical phones for background location:
   `npx expo prebuild`, then `npx expo run:android` / `npx expo run:ios`.

## Important
This is a prototype starter, not a production-ready app. The SQL access policies are intentionally permissive for development and must be replaced with strict room-member policies before real use. Add server-side room expiry, player cap enforcement on join, abuse prevention, location retention/deletion, and authenticated catch confirmation. The current client-side "GEFANGEN" button is an honour-system confirmation, not proximity verification.

Background GPS is best-effort. The 1–10 minute setting requests an update cadence; iOS and Android may delay or batch updates, especially in background or low-power conditions. Test on real devices and explain location permissions clearly. Never use the app to track anyone outside an agreed game. Avoid roads, railways, private property, and unsafe/closed areas.

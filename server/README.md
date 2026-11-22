# ihobs sync server

Cloudflare Worker + D1. Stores accounts and study-progress events only, never
documents or annotations. See `src/index.ts` for the API.

## Local

```sh
npm install
npm run db:migrate:local
npm run dev                     # http://localhost:8787
```

Run the app against it (origin must be in `ALLOWED_ORIGINS`, wrangler.toml):

```sh
cd .. && VITE_SYNC_URL=http://localhost:8787 npx vite
```

## Deploy

```sh
npx wrangler login
npx wrangler d1 create ihobs     # put the printed database_id in wrangler.toml
npm run db:migrate:remote
# set ALLOWED_ORIGINS in wrangler.toml to the app's origin(s), e.g.
#   https://you.github.io,chrome-extension://<extension id>
npm run deploy
```

Then build the app with `VITE_SYNC_URL=https://ihobs-sync.<you>.workers.dev`.
Without `VITE_SYNC_URL` the app has no account control and stays fully local.

## Not yet

- Rate limiting on `/auth/*` (add a Workers rate-limit binding before going public).
- Password reset / email verification (needs an email provider).
- Expired-session cleanup (a cron trigger: `DELETE FROM sessions WHERE expires_at < ?`).

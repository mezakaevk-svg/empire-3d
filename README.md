# EMPIRE 3D

Telegram Mini App: 3D city + clicker + business upgrades.

## Local run

1. Install Node.js 20+.
2. Run `npm install`.
3. Set `DEMO_MODE=true`.
4. Run `npm start`.
5. Open `http://localhost:3000`.

Without `DATABASE_URL`, demo mode stores one temporary demo account in server memory. It resets when the server restarts. Do not use demo mode for real player accounts.

## Render deployment

1. Create a PostgreSQL database in Render.
2. Create a Web Service from this GitHub repository.
3. Build command: `npm install`
4. Start command: `npm start`
5. Add environment variables:
   - `DATABASE_URL` = Render PostgreSQL internal connection string
   - `BOT_TOKEN` = token from BotFather (keep secret)
   - `DEMO_MODE` = `false`
6. Run `db/schema.sql` once against the database using Render Shell or a PostgreSQL client.
7. Deploy and check `/health`.

## Telegram setup

- Create a bot with @BotFather.
- Set the Mini App URL to the deployed HTTPS URL using BotFather's Mini App configuration.
- Add the bot token only to Render environment variables. Never put it in browser JavaScript or GitHub.
- The backend verifies Telegram `initData` before serving player endpoints.

## Current MVP scope

- Responsive dark interface for phones.
- Three.js isometric-style 3D city scene.
- Server-authoritative tap and building purchase endpoints.
- PostgreSQL player/building schema.
- Public city preview endpoint scaffold.

## Next development milestones

1. Offline income with server timestamps and transaction-safe accrual.
2. Construction placement, inventory and multiple city plots.
3. Friends, visits, public profiles and leaderboards.
4. Production chains, energy and resource economy.
5. Admin tools, anti-cheat limits, backups and monitoring.

This is an early development starter, not a finished production economy. Before opening to the public, add rate limiting, robust input validation, backups, migrations, privacy controls and production monitoring.
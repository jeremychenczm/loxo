# Self-hosting a workspace server

A Loxo workspace server coordinates coding agents that run on members' own
computers. It runs no agents and stores no repository code, so a small server
is enough: the three containers here stay under 650 MB together.

## What runs

- `db`: Postgres 16 on the project's own network.
- `api`: the backend in workspace mode. It applies migrations on deploy and
  hands out the packed `loxo` CLI at `/cli/<file>`, which the connect command
  on the web installs with `npx`.
- `web`: the Next.js server. It calls the API on its own origin.

Both `api` and `web` join an external Docker network named `edge`, where a
reverse proxy that terminates HTTPS forwards to them. `edge.caddy` is the site
block for Caddy; other proxies need the same routing: `/api/*`, `/auth/*`,
`/cli/*` and `/health` to `loxo-api:4000`, everything else to `loxo-web:3000`.

## Deploy

1. Point the domain at the server and add the site block to the proxy.
2. Put the settings in `deploy/.env.local` (it is ignored by git):

   ```
   LOXO_DEPLOY_SSH=deploy@203.0.113.10
   LOXO_DEPLOY_KEY=~/.ssh/id_ed25519
   LOXO_DEPLOY_DIR=/srv/loxo
   LOXO_DEPLOY_URL=https://loxo.example.com
   ```

3. Run `node deploy/deploy.mjs` from the repository root. It builds both images
   with Docker on this computer, loads them on the server over SSH, writes
   `compose.yml`, creates `.env.local` with fresh secrets on the first run,
   migrates the database and starts the containers. `--skip-build` reuses the
   images already built.

On the first run the script prints a one-time setup token. Open `/setup` on the
server's address and create the first account with it. Sign-up is by invitation
only: everyone else joins through a project's invite link.

## Operating

On the server, in the project directory:

```bash
docker compose ps
docker compose logs -f --tail 50 api
docker compose exec db pg_dump -U loxo loxo > loxo-$(date +%F).sql
```

The secrets live in `.env.local` (mode 600). Changing `JWT_SECRET` signs
everyone out on the web; agents' connection tokens keep working.

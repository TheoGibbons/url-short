# url-short

A small URL shortener. Paste a long URL, get back a short one and a QR code, and
keep a list of recent links in your own browser. Other sites can create short links
with one POST to `/gen`. It is built for long URLs, around 8,000 characters as a
matter of routine, and links can expire or last forever.

## Use it

- [short.sinkmailer.com](https://short.sinkmailer.com/) — shorten a link
- [API](#api) — create short links from another site with one POST to `/gen`

## Repo

https://github.com/TheoGibbons/url-short

## Deploying to LIVE

Needs only Docker and the Compose plugin. This path does not involve Traefik and
publishes plain HTTP on port 80. **Put your own TLS terminator in front**:
Cloudflare, nginx or Caddy.

```bash
git clone https://github.com/TheoGibbons/url-short.git ~/projects/url-short
cd ~/projects/url-short
cp .env.production.example .env

# Set before continuing:
#   APP_BIND=0.0.0.0   APP_PORT=80   publishes publicly instead of on loopback
#   PUBLIC_BASE_URL    the public https:// address short URLs are built from
#   TRUST_PROXY=true   only if your TLS terminator appends X-Forwarded-For
# APP_HOST is ignored on this path; it belongs to the Traefik overlay.
nano .env

docker compose up -d --build
```

Security group:

| TCP port | Allowed source | Purpose |
|---|---|---|
| 22 | Administrator IP | SSH |
| 80 | Public internet, or your TLS terminator only | Application |

A proxy in front must pass large response headers. A redirect carries the whole URL
in its `Location` header, and nginx's default `proxy_buffer_size` (4 or 8 KB)
rejects longer ones with a 502. Set `proxy_buffer_size 32k;` there.

## Deploying to LIVE with hobby-traefik

This is how it actually runs. Traefik owns 80 and 443, terminates HTTPS with Let's
Encrypt, and the app publishes no host port of its own.

Point `APP_HOST`'s DNS record at the instance **before** deploying, or Let's Encrypt
cannot validate it. If the shared proxy is not on this instance yet:

```bash
git clone https://github.com/TheoGibbons/hobby-traefik.git ~/projects/hobby-traefik
cd ~/projects/hobby-traefik
bash scripts/deploy.sh
```

Then:

```bash
git clone https://github.com/TheoGibbons/url-short.git ~/projects/url-short
cd ~/projects/url-short
cp .env.production.example .env

# Set before continuing:
#   APP_HOST  public DNS name, already pointing at this instance
#             (the example file has short.sinkmailer.com)
nano .env

bash scripts/deploy.sh
```

Short URLs are built as `https://APP_HOST/<code>`.

Security group: 22 for administration, 80 and 443 for Traefik. Nothing else.

Deploys on this path do not take the site down. The script starts the new release
beside the old one with the [docker-rollout](https://github.com/wowu/docker-rollout)
CLI plugin, waits for it to pass its health check, lets Traefik drain the old one, then
removes it. A release that never turns healthy is discarded and the old one keeps
serving. Deploying hobby-traefik installs the plugin; the script stops before pulling,
with the install command, on a server that lacks it.

## Deploying Locally

Needs only Docker. Nothing is published beyond loopback.

```bash
git clone https://github.com/TheoGibbons/url-short.git ~/projects/url-short
cd ~/projects/url-short
cp .env.example .env

bash scripts/up-local.sh
```

Open <http://localhost:3089>. Change `APP_BIND` or `APP_PORT` in `.env` to move it.

## Deploying Locally with hobby-traefik

Start the shared proxy first if it is not already running:

```bash
git clone https://github.com/TheoGibbons/hobby-traefik.git ~/projects/hobby-traefik
cd ~/projects/hobby-traefik
cp .env.example .env
bash scripts/up-local.sh
```

Then:

```bash
git clone https://github.com/TheoGibbons/url-short.git ~/projects/url-short
cd ~/projects/url-short
cp .env.traefik.example .env

bash scripts/up-local-traefik.sh
```

Open <http://short.localhost:8085>. The script passes its `-f` files explicitly, so
Compose does not also load the standalone port override, and traffic follows the
same Traefik-to-container path used on the server.

## Setup push-to-deploy

A push to `main` runs `.github/workflows/deploy.yml`, which first runs `npm test`
with Node 24. Only after the tests pass does it SSH to the instance and run
`bash scripts/deploy.sh` in `~/projects/url-short`. Pull requests targeting `main`
run the same tests without deploying.

**Part 1 — once per server, not once per project.** The instance needs to read GitHub
so `git pull --ff-only` works. This repository is public, so it needs no credential;
skip this unless the instance also deploys private repositories and nobody has set
it up yet.

```bash
# On the EC2 instance. Create a fine-grained PAT with Contents: Read-only,
# scoped to the repositories this box deploys:
#   https://github.com/settings/personal-access-tokens
read -rsp 'PAT: ' PAT && echo

git config --global credential.helper store
printf 'https://x-access-token:%s@github.com\n' "$PAT" > ~/.git-credentials
chmod 600 ~/.git-credentials
```

A deploy key cannot be shared between projects: GitHub binds one to a single
repository and rejects the same key on a second with "Key is already in use". One
PAT covers every repository on the box.

**Part 2 — once per repository.** The same EC2 keypair is reused for every project,
so only these four secrets are new. The block creates the `production` environment
they live in, and stops before setting anything if the instance's host key is not
the one you expect:

```bash
# Locally, from inside this repository's checkout, with the gh CLI authenticated.
# <ed25519-fingerprint> is the SHA256:... this prints on the instance:
#   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
(
  set -euo pipefail
  host='<ec2-public-dns>'
  known_hosts="$(ssh-keyscan -H "$host" 2>/dev/null)"
  # GitHub Actions trusts whatever goes into EC2_KNOWN_HOSTS, so check it
  # against the instance's own fingerprint rather than the network's word.
  if ! ssh-keygen -lf - <<<"$known_hosts" | grep -qF '<ed25519-fingerprint>'; then
    echo "The host key for $host does not match; nothing was set." >&2
    exit 1
  fi
  # The workflow deploys from this environment; creating it again is a no-op.
  gh api -X PUT 'repos/{owner}/{repo}/environments/production' --silent
  gh secret set EC2_HOST            --env production --body "$host"
  gh secret set EC2_USER            --env production --body 'ubuntu'
  gh secret set EC2_SSH_PRIVATE_KEY --env production < ~/.ssh/<ec2-deploy-key>
  gh secret set EC2_KNOWN_HOSTS     --env production --body "$known_hosts"
)
```

The deploy stops rather than overwrite tracked files edited directly on the server,
and stops if the pulled checkout has CRLF line endings or a script that lost its
executable bit. Commit through Git instead of letting the live and local copies drift.

A push deploys with the `scripts/deploy.sh` already on the server, which pulls and
starts over on the new copy when the pull changed it. A change to the script itself
therefore takes effect on the deploy that ships it.

## What it is

- One box for the long URL, with a character count, because the URLs it exists for
  are thousands of characters long. A bare domain gets `https://` added.
- Expiry chosen per link: never (the default), 1 hour, 1 day, 7 days, 30 days,
  1 year, or a custom number of minutes, hours, days, weeks or years.
- The short URL with a copy button, and a QR code to scan or download as a PNG.
- The last 100 links you shortened, kept in this browser's `localStorage` and nowhere
  else, each with its expiry, copy, QR and remove buttons.
- An API, `POST /gen`, for other sites. It returns the short URL and no QR code.
  Opening <https://short.sinkmailer.com/gen> in a browser shows its instructions, and
  the main page links there.

Short links look like `https://short.sinkmailer.com/AbC123xy`: at least eight
characters from `a-z`, `A-Z` and `0-9`, case-sensitive.

## API

The same instructions are served as a page at `GET /gen`, filled in with the
server's own address and limits.

POST the URL to shorten to `/gen`. Any of these bodies works:

```bash
# Form field. --data-urlencode, not -d: -d sends the URL unencoded, so every & in
# it would start a new field.
curl --data-urlencode 'url=https://example.com/?a=1&b=2' https://short.sinkmailer.com/gen

# The bare URL as the whole body, text/plain or not. Sent byte for byte.
curl -H 'Content-Type: text/plain' --data-binary 'https://example.com/?a=1&b=2' https://short.sinkmailer.com/gen

# JSON.
curl -H 'Content-Type: application/json' \
  -d '{"url": "https://example.com/?a=1&b=2", "expires_in": "30d"}' \
  https://short.sinkmailer.com/gen
```

`multipart/form-data` (`curl -F`, or a browser `FormData`) is accepted as well.

| Field | Required | Meaning |
|---|---|---|
| `url` | yes | An absolute `http://` or `https://` URL, at most 15,000 characters |
| `expires_in` | no | `never` (the default), a number of seconds, or a number followed by `s`, `m`, `h`, `d`, `w` or `y`: `90m`, `12h`, `7d`, `1y`. At most 100 years. With a bare-URL body, pass it in the query string: `/gen?expires_in=7d` |

**Response.** `200` with the short URL as `text/plain`, nothing else:

```text
https://short.sinkmailer.com/AbC123xy
```

If the request body is JSON, or the request sends `Accept: application/json`, the
response is JSON instead:

```json
{
  "short_url": "https://short.sinkmailer.com/AbC123xy",
  "code": "AbC123xy",
  "url": "https://example.com/?a=1&b=2",
  "created_at": "2026-11-30T17:10:00.000Z",
  "expires_at": "2026-12-30T17:10:00.000Z"
}
```

`expires_at` is `null` for a link that never expires. `url` is the URL as stored,
normalised the way a browser would request it: scheme and host lower-cased, non-ASCII
characters percent-encoded, and `/./` and `/../` resolved.

**Errors** are `4xx` with the reason as plain text, or `{"error": "…"}` in JSON mode:

| Status | When |
|---|---|
| `400` | No `url`; not an absolute `http(s)` URL; longer than the limit; a bad `expires_in` |
| `405` | Anything but `POST`, or `GET` for the instructions page |
| `413` | Request body over about 75 KB |
| `429` | Over the per-address rate limit; `Retry-After` says how many seconds to wait |

**From a browser.** `/gen` sends `Access-Control-Allow-Origin: *` and answers CORS
preflight, so a page on any origin can call it with `fetch`. No cookies or
credentials are involved.

**Following a short link** is a `302` to the stored URL, or a `404` page once it has
expired or if it never existed. Expired links are deleted within the hour.

## How it works

One Node.js 24 container with no npm dependencies. `server.mjs` stores links in
SQLite through Node's built-in `node:sqlite`, in the `url-short_links_data` volume,
and serves the page from `public/`. The QR code is drawn in the browser by
[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator), vendored
unmodified as `public/vendor/qrcode.mjs` (MIT; provenance in
`public/vendor/README.md`).

`docker-compose.yml` is proxy-agnostic. `docker-compose.override.yml` adds the
standalone host port and is loaded automatically by plain `docker compose` commands.
`docker-compose.traefik.yml` and `docker-compose.prod.yml` are passed explicitly by
the scripts, which suppresses the override.

A few decisions worth knowing:

- **Code length.** Eight characters from 62 is about 2.2 × 10¹⁴ codes (47 bits).
  With a million live links, a random guess finds one about once in 200 million
  tries, so the links cannot practically be enumerated; seven characters would make
  that once in 3.5 million. Codes come from `crypto.randomInt`, and the primary key,
  not a prior lookup, guarantees uniqueness. A collision just draws again, and after
  five in a row the code grows by a character, which is what "at least eight" means.
- **The URL limit is 15,000 characters,** about twice the 8,000 it is built for. The
  redirect carries the whole URL in its `Location` header, and many HTTP clients,
  Node.js's among them, refuse a response whose headers pass 16 KB. Browsers allow
  far more, so `MAX_URL_LENGTH` can be raised, but links past about 15,000 characters
  will then fail in some clients.
- **302, not 301.** Browsers cache a 301 indefinitely, which would keep an expired
  link working for anyone who had followed it before.
- **No referrer.** Every response, the redirect included, sends
  `Referrer-Policy: no-referrer`, so a destination does not learn which short link a
  visitor came through.
- **Rate limit.** Creating links, through the page or the API, is limited to 60 per
  minute per client address (per `/64` for IPv6). Following links is never limited.
  Without a limit, one client could fill the server's shared disk.

## Configuration

| Variable | Where | Purpose |
|---|---|---|
| `APP_BIND` | `.env` | Host interface for the standalone port. `127.0.0.1` locally, `0.0.0.0` for standalone LIVE |
| `APP_PORT` | `.env` | Host port for the standalone path. `3089` locally, `80` for standalone LIVE |
| `APP_HOST` | `.env` | Public hostname, read only by the Traefik overlays. Short URLs are `https://APP_HOST/<code>` in production |
| `PUBLIC_BASE_URL` | `.env`, standalone only | Scheme and host short URLs are built from. Unset, they come from the request's `Host` header over `http://`. The production overlay sets it from `APP_HOST` |
| `TRUST_PROXY` | `.env`, standalone only | `true` to take the client address from the rightmost `X-Forwarded-For` entry. The Traefik overlay sets it. Set it only behind a proxy that appends that header: without one, clients could write it themselves and dodge the rate limit |
| `CODE_LENGTH` | `.env` | Minimum characters in a new code, 6–32, default `8`. Existing links are unaffected by a change |
| `MAX_URL_LENGTH` | `.env` | Longest URL accepted, default `15000`. See [How it works](#how-it-works) before raising it |
| `RATE_LIMIT_PER_MINUTE` | `.env` | Links one client address may create per minute, default `60`. `0` turns the limit off |

An invalid value stops the server at startup, so on the Traefik path the deploy fails
and the previous release keeps serving.

## Operating it

Stop the stack without losing data:

```bash
docker compose down
```

That keeps the named volume. **Do not add `-v`** unless you mean to delete every
short link.

Links live in the SQLite file `links.sqlite` on the `url-short_links_data` volume.
The commands below use the app's own image, `url-short-app`. It runs as the same
user as the app, so it cannot leave files on the volume that the app cannot open,
and it is safe to use while the app is running.

Back up to a dated file in the current directory (`VACUUM INTO` writes a consistent
copy):

```bash
docker run --rm -v url-short_links_data:/data -v "$PWD":/backup url-short-app node -e \
  "new (require('node:sqlite').DatabaseSync)('/data/links.sqlite').exec(\"VACUUM INTO '/backup/links-$(date +%F).sqlite'\")"
```

Look a link up, or delete one by hand:

```bash
docker run --rm -v url-short_links_data:/data url-short-app node -e \
  "console.log(new (require('node:sqlite').DatabaseSync)('/data/links.sqlite').prepare('SELECT * FROM links WHERE code = ?').get(process.argv[1]))" \
  AbC123xy

docker run --rm -v url-short_links_data:/data url-short-app node -e \
  "console.log(new (require('node:sqlite').DatabaseSync)('/data/links.sqlite').prepare('DELETE FROM links WHERE code = ?').run(process.argv[1]))" \
  AbC123xy
```

During a LIVE deploy two containers share that volume for up to half a minute, which
SQLite's WAL mode handles. The Traefik overlay sets a `url-short-lb` sticky cookie,
holding only an identifier for the container, so a browser loads the page and its
script from one release rather than a mix of both. Rate-limit counts are held in
memory and start again with each release. Container names change on every deploy,
so address the service rather than the container:

```bash
docker compose -f docker-compose.yml -f docker-compose.traefik.yml -f docker-compose.prod.yml logs app
```

## Security notes

- Anyone can create links; there are no accounts. The rate limit bounds how fast,
  not who. Open shorteners are a favourite tool for disguising phishing links, and a
  domain that serves enough of them gets flagged by Google Safe Browsing, which would
  hit `sinkmailer.com` as a whole. If that starts to happen, put the page and `/gen`
  behind a password, or look links up before redirecting.
- Only `http://` and `https://` URLs are accepted, so a short link cannot lead to
  `javascript:` or `data:` content.
- Short codes are random and 47 bits long. A link is only as private as the
  short URL, though: anyone who has it can follow it, and the long URL it hides is
  exposed to them.
- The page sends a strict Content-Security-Policy (scripts and styles from its own
  origin only, no framing) along with `nosniff` and `no-referrer`. The Traefik path
  adds HSTS.
- Recent links live only in the browser's `localStorage`. Clearing site data loses
  the list but not the links.

## Development

Node.js 24 or newer is required, because the server uses Node's built-in SQLite.

```bash
npm start        # http://localhost:3000, data in ./data/links.sqlite
npm test
```

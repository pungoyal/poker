# Security policy

## Supported versions

Only the latest release on the `main` branch receives fixes.

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report it privately through GitHub's
[private vulnerability reporting](https://github.com/pungoyal/poker/security/advisories/new).
Include the version or commit, steps to reproduce and the impact you expect.

You can expect an acknowledgement within a few days. Once a fix is ready we will
publish an advisory and credit you, unless you prefer to stay anonymous.

Relevant areas include the page's handling of stored and imported hands, the
LLM coach's handling of your API key and of the network responses it streams,
the Docker image, and the CI and deploy workflows.

## Your API keys and network requests

The AI coach is optional. Any API key you enter in Settings is kept in your
tab's `sessionStorage` by default (cleared when the tab closes) unless you opt
in to "Remember keys in this browser" (`localStorage`), and is sent only to the
provider endpoint you selected (`generativelanguage.googleapis.com`,
`api.anthropic.com`, `api.openai.com`, `openrouter.ai`, or a local
`localhost`/`127.0.0.1` OpenAI-compatible server), straight from the page; there
is no server in between. The page's Content Security Policy (`connect-src`)
restricts outbound browser requests to those four provider hosts and loopback
(`localhost` / `127.0.0.1`); self-hosted Docker deployments can allow additional
HTTPS endpoints in `web/nginx.conf`. Anyone with access to your browser profile
can read remembered keys, so use keys you can revoke and leave "Remember keys"
off on a shared device. Keys are never written to hand histories or exports.
Each request carries the current hand's cards, actions and coaching
conversation.

Fonts are loaded from Google Fonts (`fonts.googleapis.com` / `fonts.gstatic.com`).
The hosted `poker.vaari.dev` deployment also includes SRI-pinned cookieless
Umami analytics (`stats.vaari.dev`); self-hosted and Docker builds omit
analytics.

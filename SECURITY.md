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

The AI coach is optional. Keys are stored per provider in `sessionStorage`
(cleared when the tab closes) unless you opt in to "Remember keys in this
browser" (`localStorage`). Requests go straight from your browser to the
provider you select; there is no server in between. CSP `connect-src` restricts
outbound connections to `generativelanguage.googleapis.com`,
`api.anthropic.com`, `api.openai.com`, `openrouter.ai`, and `localhost` /
`127.0.0.1` (extend `web/nginx.conf` for custom HTTPS endpoints when
self-hosting). Use revocable keys and leave "Remember keys" off on shared
devices. Keys are never written to hand histories or exports.

Fonts load from Google Fonts (`fonts.googleapis.com` / `fonts.gstatic.com`).
The hosted `poker.vaari.dev` build adds SRI-pinned cookieless Umami analytics
(`stats.vaari.dev`); self-hosted and Docker builds omit analytics.

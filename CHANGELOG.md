# Changelog

## 1.0.1 (13 December 2026)

Server only; the tablet apps stay at 1.0.0.

- Indexes for the lookups by account, mini app and previous pairing code (database schema 6). Listing screens, pairing and deleting an account or a mini app no longer read the whole screens table.
- Sign-in emails: one network (an IPv4 /24, an IPv6 /48) may use only a twentieth of the hourly cap. Before, about six addresses asking codes for made-up emails could keep every new person out for an hour.
- `MOSAIPY_CLOUDFLARE=1`: behind Cloudflare the caller is `CF-Connecting-IP`, believed only on connections from Cloudflare's address ranges.
- The dashboard cookie is renewed with use, once a day: it no longer expires after 30 days for someone who signs in every day.
- The worker that compiles mini apps no longer receives the server's settings and secrets (SMTP password, API keys).
- The command line works on Windows (`compile`, `upload`, `deploy` could not load esbuild), and its help shows the `compile` line.
- New tests: one account can't see or change another's screens, mini apps, reports or keys.

## 1.0.0 (12 December 2026)

First public release: the server, the tablet app for Android 7.1.1 and later, the one for Android 5.0 to 7.1.0, the command-line tool and the example mini apps.

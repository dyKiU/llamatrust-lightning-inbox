# Security, retention, and upgrade contract

This describes the code in this checkout, not an assertion that a running deployment
has applied it. The service is receive-only. Email content, subjects, claimed senders,
and extracted links are untrusted input, including when consumed by an agent.

## Credentials and migration

- Use `Authorization: Bearer <retrieval_token>` on `/api/v1/inboxes/access/status`,
  `/access/codes`, `/access/claims`, `/access/claim`, and `/access/claim/ack`.
- Reading or acknowledging a claim additionally requires `X-Claim-Token`.
- Use the ownership bearer on `/api/v1/inboxes/owner/status`, `/owner/renew`, and
  `/owner/release`. The existing body-token renewal endpoint is also supported.
- ID-based management requires the owning client bearer (or the privileged global
  API key, if configured). Do not distribute the global key to ordinary clients.
- Production disables secret-in-URL routes by default. A temporary
  `ALLOW_LEGACY_TOKEN_URLS=1` override is available for migration. Proxy logs must
  be sanitized before enabling it. Headers alone do not protect a client that logs
  request headers, response bodies, or agent transcripts.
- Startup migrates existing plaintext retrieval and claim tokens to SHA-256 hashes,
  clearing their plaintext columns. Existing credentials still work. Client and
  ownership credentials were already hashed. There is no token recovery endpoint.
- Renewal no longer returns `retrieval_token`; keep the original. The owning client
  can POST `/:id/rotate-retrieval-token` to replace it. Rotation revokes the previous
  token, clears pending claims, and invalidates ack receipts. Save the new token.
- Archive clears mailbox credentials and content. Release deletes the persistent
  mailbox record. Both keep a permanent hash of the alias to prevent reassignment.
  Startup reserves all currently present aliases; aliases deleted before this upgrade
  cannot be recovered automatically. Import any historical reservations before rollout
  if such records are available. Do not restore an old database into public service
  without reconciling alias reservations and credential revocations.

Before upgrade, make an access-restricted encrypted backup and test restoration and
this migration on a copy. Backups contain live credentials and messages until separately
expired. Do not run old application code against the migrated database: old versions
expect recoverable retrieval tokens. Rollback requires a coordinated database restore.

## Retrieval and processing guarantees

`GET /access/codes?after=0&limit=100` returns pending items in ascending integer ID
order, `next_after`, and `has_more`. IDs resolve equal-timestamp ties. Persist the
cursor only after handling the returned page; retry the same cursor after a lost
response. Without `after`, the API returns at most 100 newest items.

The cursor tracks arrival, not claim visibility. Rescan from `after=0` after claim
expiry or worker recovery to rediscover messages hidden by earlier claims. Claim
creation accepts 1–100 message IDs, uses an atomic database transaction, and returns
only items actually acquired. Concurrent consumers cannot acquire the same item
while its claim is live. Reads of a claim are repeatable until ack or expiry.
If claim creation's response is lost, wait for the claim TTL and rescan; claim creation
itself is not idempotent. Do not assume an all-or-nothing batch acquisition.

Ack is idempotent for the same claim token and message-ID selection for 24 hours,
or until the mailbox expires, is archived/released, or its retrieval token rotates.
Changing the selection is a different request. Exactly-once external side effects
are not guaranteed; consumers must deduplicate work using the mailbox/message ID.

Polling responses advertise two seconds via `Retry-After` and `poll_after_seconds`.
Follow `has_more` immediately, then back off with jitter. Honor `Retry-After` on 429;
use exponential backoff for transient failures. There are no outbound webhooks or
long-held polling connections in this version.

Each item includes ID, receipt time, unverified envelope sender, subject, extraction
method, heuristic confidence, candidates, and separate HTTPS `links`. Links are never
fetched. They include `host` and `trusted: false`. Validate the exact expected service
domain and action before opening one. Render subjects as text. Authentication reports
`unverified`, with null SPF/DKIM/DMARC: this bridge does not yet run trusted sender
authentication checks. Sender-provided `Authentication-Results` is not trusted.

## Retention enforced by the application

| Data | Lifetime / erasure |
| --- | --- |
| Raw MIME, body, HTML, attachments | Not stored by the app; transient in memory during ingestion. Historical legacy `messages.body` fields are covered by message purging. |
| Code, candidates, links, sender, subject | At most 24 hours after receipt, and no later than lease expiry. Ack scrubs these fields immediately. Archive/release deletes messages immediately. |
| Ack receipt / scrubbed message row | Up to 24 hours, further bounded by mailbox lifecycle. Receipts contain a hash and count, not the code. |
| Webhook deduplication IDs/status | Up to 24 hours. Incoming delivery IDs are hashed before storage. Deduplication across longer intervals is not promised. |
| Disposable inbox metadata, invoice references, credential hashes | Removed seven days after lease expiry. |
| Archived inbox metadata | Removed seven days after archive. |
| Persistent sleeping identity, ownership hash, invoice references | Reserved until explicit release; message content is still purged at lease expiry. |
| Client-token metadata, user label, invoice reference and token hash | Removed seven days after its configured expiry. |
| Alias reservation hash | Indefinite, including after release. No message or owner data is stored in this reservation table. |

The sweep runs at startup and every 60 seconds while the app is healthy. Sensitive
retrieval also enforces lifetime bounds. During downtime, physical deletion resumes
at startup; do not promise deletion while the machine is offline. `secure_delete` is
enabled in SQLite, but logical deletion is not a guarantee of erasure from filesystem
snapshots, SSD storage, WAL/journal copies, swap, or external backups.

Proxy/MTA logs, journald, SMTP spool, filesystem snapshots, backups, and optional LLM
providers are outside this application's deletion control. Operators must configure
and publish their actual retention separately. Use encrypted storage/backups, restrict
read access, exclude message-bearing databases from long-term general backups where
possible, and test expiry and restore procedures. Do not advertise a universal 24-hour
physical erasure guarantee based solely on the application TTL.

## Availability and parser boundaries

- JSON limits: API 64 KiB; webhook 512 KiB. Email fields: sender/subject 1 KiB each,
  plain/HTML 64 KiB each, MIME 256 KiB; recipient 320 bytes.
- Deterministic MIME traversal: maximum depth 16 and shared budget 128 nodes.
- Extraction: up to four workers, 32 MiB old-generation / 8 MiB young-generation
  JavaScript heap limits per worker, three-second timeout (ten with optional LLM).
  These are worker limits, not a separate OS security sandbox; add service memory
  limits and a dedicated unprivileged account.
- At most 500 retained message rows per inbox. Over-capacity ingestion returns 503;
  the SMTP bridge retries rather than acknowledging mail that was not stored.
- API: 600 requests/minute per source IP and per bearer credential, plus 30 client
  provisioning requests/minute per source. Limiter maps are capped at 10,000 hashed
  keys per limiter. Limits are per process and reset on restart; use a shared limiter
  before adding replicas. Provisioning also limits pending inboxes to 20 per owner
  and 10,000 globally, and pending client-token requests to 10,000 globally.
- SMTP scaffold: maximum message size 1 MiB, 64 MIME parts, 15-second internal
  handoff deadline and 32 KiB response bound. Generic and legacy plugins both need
  updating if either is deployed. The systemd template reads the matching
  `LIGHTNING_INBOX_*` values from `/etc/lightning-inbox-haraka.env`.
- Monitor disk free space, mail rejection/retry rate, extraction failures, sweep
  failures, and certificate expiry. Add upstream SMTP connection/IP throttling;
  HTTP rate limits do not protect port 25.

LLM extraction is off unless `LLM_EXTRACTION_ENABLED=1` and a URL is configured.
Enabling it sends up to 2,000 characters of extraction text plus the subject to that
endpoint. Use a dedicated extraction-only model with no agent tools or account-wide
privileges; agree its retention separately. Output must be a bounded token present in
the source text. Prompt instructions alone are not a security boundary.

## Deployment checks

Use the nginx example under `deploy/`, adapting the certificate/domain placeholders.
The app binds loopback by default (`HOST=127.0.0.1`). Only a trusted loopback proxy
may supply forwarded IPs. Block direct access to the app/database and public access to
`/webhook/internal/`. Do not expose the SMTP bridge secret or log request/response
bodies. nginx error logs can still contain request paths on exceptional failures;
restrict their access/retention and disable URL-token compatibility promptly.

HSTS, no-store, nosniff, no-referrer, and a restrictive CSP are returned by the app;
nginx must protect its own errors too. Server version headers are disabled in the
nginx example. Provision real random secrets of at least 32 characters; example
placeholders fail production startup. Leave the privileged global API key unset
unless it is required. Keep management SSH private or source-restricted.

Run `npm ci`, `npm test`, `npm audit`, and `python3 scripts/check-public-files.py`.
Then test a staging deployment with fresh test identities: proxy headers, actual SMTP
receipt, rejection limits, credential migration/rotation, expiry, and recovery from a
stopped worker. No local unit/integration run proves those deployed controls.

# Amail

A local-first Gmail referral outreach automation tool backed by SQLite (`node:sqlite`), built with TypeScript, Zod, Nodemailer, ImapFlow, and Handlebars. Usable as a **CLI**, a local **HTTP JSON API** (`amail serve`), or an **MCP server** (`amail mcp`) for AI agents.

---

## Features

- **Persistent local SQLite storage (`node:sqlite` + WAL):** Single file (`data/amail.db`) tracking companies, contacts, sent emails (`Message-ID`, `In-Reply-To`, `References`), and synced replies. No native C++ dependencies (`>=22.5.0` built-in SQLite).
- **Strict JSON validation (`zod`):** Requires `company`, `name`, `email`, `role`, `jobUrl`, and a personalized `note` (`>= 5` chars) so generic copy-paste spam never enters the queue. Automatically deduplicates emails and normalizes companies by domain/name.
- **Anti-spam pacing & guardrails:**
  - Randomized delays between sends (`minDelaySeconds`–`maxDelaySeconds`)
  - Timezone-aware daily cap (`dailyCapTimezone` converted to UTC in code, not SQLite `localtime`)
  - **Recipient-timezone sending window** (optional per-contact `timezone`, falling back to `defaultRecipientTimezone`)
  - Per-company concurrency (`maxActivePerCompany`) and cooldown (`companyCooldownDays`)
  - Plain-text Handlebars templates (`strict: true`, `noEscape: true`, zero tracking pixels)
- **Gmail IMAP sync & threaded follow-ups:**
  - Automatically syncs Gmail `INBOX` before `send` and `followup`
  - Matches replies (`In-Reply-To`, `References`, or sender email), flags bounces (`do_not_contact = 1`), and snoozes Out-of-Office auto-replies (`snooze_until`)
  - Sends polite threaded follow-ups (`Re: <subject>`, `In-Reply-To`, `References`) after configured business days (default `maxSteps = 1`)
  - Marking a contact `referred` auto-pauses remaining `new` contacts at that company
- **Crash-safe sending:** Writes a `sending` lock row before SMTP and never auto-retries crashed rows; warns on startup so you can check Gmail Sent and resolve via `amail resolve`.
- **Three interfaces, one core:** CLI (`amail ...`), HTTP JSON API (`amail serve`), and MCP stdio server (`amail mcp`).

---

## Requirements

- **Node.js `>= 22.5.0`** (uses built-in `node:sqlite`)
- A **Gmail account** with **2-Step Verification** enabled and a **16-character Google App Password**

---

## Quick Setup

1. **Install dependencies and build:**
   ```zsh
   npm install
   npm run build
   ```

2. **Create `.env` from `.env.example`:**
   ```zsh
   cp .env.example .env
   ```
   Edit `.env`:
   ```env
   GMAIL_USER=yourname@gmail.com
   GMAIL_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx
   DB_PATH=./data/amail.db
   # Optional bearer token for "amail serve"
   # AMAIL_API_TOKEN=change-me-to-a-long-random-secret
   ```
   *(To generate a Gmail App Password: Google Account → Security → 2-Step Verification → App passwords.)*

3. **Create `config.json` from `config.example.json`:**
   ```zsh
   cp config.example.json config.json
   ```
   Update `sender` (`myName`, `myRole`, `myLinkedIn`, `myGithub`, `myPortfolio`, `resumeUrl`, `summaryLine`), `limits`, `window`, and `followups` in `config.json`.

4. **Customize templates (optional):**
   Edit [templates/referral-default.txt](templates/referral-default.txt), [templates/followup-1.txt](templates/followup-1.txt), and [templates/followup-2.txt](templates/followup-2.txt).

5. **Run diagnostics (checks config, `.env`, SQLite, templates, Gmail SMTP & IMAP):**
   ```zsh
   npm run amail -- doctor
   ```

---

## Input JSON Format

See [examples/contacts.sample.json](examples/contacts.sample.json):

```json
[
  {
    "company": "Stripe",
    "name": "Priya Sharma",
    "email": "priya.sharma@stripe.com",
    "role": "Backend Software Engineer",
    "jobUrl": "https://stripe.com/jobs/listing/12345",
    "note": "Loved your engineering post on idempotent payment APIs and ledger reliability.",
    "contactTitle": "Senior Software Engineer",
    "linkedinUrl": "https://linkedin.com/in/priya-sharma",
    "timezone": "America/Los_Angeles",
    "template": "referral-default",
    "resumeVersion": "swe-backend-v2",
    "priority": 10
  }
]
```

**Required fields:** `company`, `name`, `email`, `role`, `jobUrl` (`http`/`https`), `note` (`>= 5` chars)
**Optional fields:** `contactTitle`, `linkedinUrl`, `timezone` (IANA TZ, defaults to `window.defaultRecipientTimezone`), `template` (defaults to `referral-default`), `resumeVersion`, `priority` (`-10` to `100`, higher sends first)

---

## CLI Usage

Run commands with `npm run amail -- <command>` (dev via `tsx`) or `npm start -- <command>` (compiled `dist/index.js`):

```zsh
# Verify setup, templates, SQLite, and Gmail SMTP/IMAP
npm run amail -- doctor

# Import contacts from JSON (pass --strict to fail the whole batch on any bad row)
npm run amail -- import examples/contacts.sample.json

# Preview rendered emails without sending
npm run amail -- preview --limit 5
npm run amail -- preview --id priya.sharma@stripe.com

# Dry-run send (shows selected batch & rendered text)
npm run amail -- send --dry-run --ignore-window

# Live send (syncs inbox first, asks [y/N] confirmation, sends with random gaps)
npm run amail -- send
npm run amail -- send --limit 5 --yes

# Sync Gmail INBOX for replies, bounces, and out-of-office messages
npm run amail -- sync

# Browse synced replies, bounces, and OOO snippets
npm run amail -- replies
npm run amail -- replies --classification reply --company Stripe

# Preview or send due threaded follow-ups
npm run amail -- followup --dry-run
npm run amail -- followup

# List contacts & statuses
npm run amail -- list
npm run amail -- list --status new --company Stripe

# Mark outcome (referred auto-pauses remaining "new" contacts at that company)
npm run amail -- mark priya.sharma@stripe.com --outcome referred

# Resolve an email stuck in "sending" state after an unclean crash
npm run amail -- resolve 12 --sent
npm run amail -- resolve 12 --failed --reason "Not in Gmail Sent"

# View stats & daily quota
npm run amail -- stats

# Create a WAL-consistent SQLite backup
npm run amail -- backup
```

---

## Templates

Templates in `templates/*.txt` must start with `Subject: ...` on the first line followed by the plain-text body. They are compiled with Handlebars `{ strict: true, noEscape: true }`.

Available variables:
- **Contact:** `{{firstName}}`, `{{fullName}}`, `{{email}}`, `{{company}}`, `{{role}}`, `{{jobUrl}}`, `{{note}}`, `{{contactTitle}}`
- **Sender (`config.json`):** `{{myName}}`, `{{myRole}}`, `{{myLinkedIn}}`, `{{myGithub}}`, `{{myPortfolio}}`, `{{resumeUrl}}`, `{{summaryLine}}`
- **Follow-ups only:** `{{originalSubject}}`

---

## HTTP JSON API (`amail serve`)

Start the local server (binds to `127.0.0.1:3456` by default):

```zsh
npm run amail -- serve
# Custom host/port:
npm run amail -- serve --port 4000 --host 127.0.0.1
```

If `AMAIL_API_TOKEN` is set in `.env`, pass `-H "Authorization: Bearer <token>"` on all requests except `GET /health`. Non-loopback `--host` binding is refused unless `AMAIL_API_TOKEN` is configured (or `--allow-unauthenticated` is passed).

### Endpoints

| Method & Path | Description |
| :--- | :--- |
| `GET /health` | Health status & `stuckSendingCount` |
| `GET /stats` | Quota, funnel counts, reply rate, referrals |
| `GET /contacts?status=&company=` | List/filter contacts |
| `GET /replies?classification=&company=&contact=&limit=` | List synced reply/bounce/OOO snippets |
| `GET /emails/stuck` | List stuck `sending` rows |
| `GET /jobs/status` | Inspect running or last send/followup job |
| `POST /jobs/stop` | Gracefully abort active send/followup job |
| `POST /import` | Import JSON array (or `{ contacts, source, strict }`) |
| `POST /preview` | Render emails (`{ id?, limit? }`) |
| `POST /send` | Dry-run (`{ dryRun: true }`) or start async send (`{ confirm: true, limit?, ignoreWindow?, skipSync? }`) -> `202` |
| `POST /followup` | Dry-run or start async follow-up batch -> `202` |
| `POST /sync` | Sync Gmail IMAP INBOX |
| `PATCH /contacts/:idOrEmail/mark` | Update outcome (`{ outcome: "referred" \| "coffee_chat" \| "declined" \| "opted_out" }`) |
| `POST /emails/:id/resolve` | Resolve stuck row (`{ resolution: "sent" \| "failed", messageId?, reason? }`) |
| `POST /backup` | Create WAL-consistent DB snapshot (`{ out? }`) |

### `curl` Examples

```zsh
# Import contacts
curl -X POST http://127.0.0.1:3456/import \
  -H "Content-Type: application/json" \
  -d @examples/contacts.sample.json

# Dry-run send
curl -X POST http://127.0.0.1:3456/send \
  -H "Content-Type: application/json" \
  -d '{"dryRun": true, "ignoreWindow": true}'

# Start live send (returns 202 with jobId)
curl -X POST http://127.0.0.1:3456/send \
  -H "Content-Type: application/json" \
  -d '{"confirm": true, "limit": 5}'

# Check progress or stop cleanly
curl http://127.0.0.1:3456/jobs/status
curl -X POST http://127.0.0.1:3456/jobs/stop
```

---

## MCP Server (`amail mcp`)

Run Amail as a `stdio` MCP server so an AI assistant (Antigravity, Claude Desktop, Cursor, etc.) can import leads, preview emails, send batches after your approval, sync replies, and read response snippets.

Add to your MCP client config (make sure `npm run build` has been run first):

```json
{
  "mcpServers": {
    "amail": {
      "command": "node",
      "args": ["--no-warnings", "/Users/mac/Desktop/Amail/dist/index.js", "mcp"]
    }
  }
}
```

### Exposed Tools
- **Read / Inspect:** `amail_stats`, `amail_doctor`, `amail_list_contacts`, `amail_list_replies`, `amail_stuck_emails`, `amail_job_status`
- **Import & Preview:** `amail_import_contacts`, `amail_preview`
- **Send & Follow-up (guarded):** `amail_send`, `amail_followup` *(default `dryRun: true`; require `dryRun: false` + `confirm: true`; run asynchronously in background)*, `amail_job_stop`
- **Inbox & State Management:** `amail_sync`, `amail_mark_contact`, `amail_resolve_stuck`, `amail_backup`

---

## Development & Tests

```zsh
npm run typecheck   # TypeScript strict check
npm run build       # Compile src/ -> dist/
npm test            # Run Vitest suite (templates, cooldown/cap, follow-up/sync, HTTP, stdio MCP)
```

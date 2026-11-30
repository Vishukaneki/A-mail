# Amail — Referral Outreach CLI Plan (Simplified)

A lean, local-first CLI tool for automating personalized referral outreach via Gmail. You supply JSON lists of referral contacts (`company`, `name`, `email`, `role`, `jobUrl`, `note`, plus optional `timezone`), and `amail` handles validation, deduplication, Gmail sending with randomized gaps, recipient-timezone send windows, company cooldowns, IMAP reply/bounce tracking, and polite threaded follow-ups—persisted locally via Node's built-in `node:sqlite`.

---

## 1. Tech Stack

- **Runtime & Language:** TypeScript + Node.js (`v25.4.0`, built-in `node:sqlite` — zero native C++ addon builds)
- **CLI:** `commander` + `cli-table3` + `picocolors`
- **Validation:** `zod` (JSON batches, `config.json`, `.env`)
- **Database:** `node:sqlite` (`DatabaseSync`) with WAL mode + `PRAGMA user_version` schema versioning
- **Templating:** `handlebars` (`{ strict: true, noEscape: true }`) + explicit required-field non-empty guard
- **Email Sending:** `nodemailer` directly via Gmail SMTP (`smtp.gmail.com:465`, App Password)
- **Reply / Bounce Sync:** `imapflow` + `mailparser` (`SINCE 7 days ago`, headers-first filtering, deduped on `replies.message_id`)
- **Testing:** `vitest` focused on high-risk logic (template validation, cooldown & daily-cap selection, follow-up timing, bounce/reply matching)

---

## 2. Simplified Data Model (4 Tables)

All timestamps are stored in **UTC ISO-8601**. Schema initialized & evolved via `PRAGMA user_version` in `src/db.ts`.

1. **`companies`**
   - `id`, `name`, `normalized_name` (`UNIQUE`), `domain` (partial `UNIQUE` excluding free email domains)
   - `status` (`active | paused | referred | exhausted`)
   - `max_active_contacts` (default `2`), `cooldown_days` (default `7`)
   - `created_at`, `updated_at`
2. **`contacts`** *(includes role/referral fields directly—no separate `applications` table)*
   - `id`, `company_id` FK -> `companies.id`
   - `full_name`, `first_name`, `email` (`COLLATE NOCASE UNIQUE`), `contact_title`, `linkedin_url`, `timezone` (optional per-contact IANA TZ), `source`
   - `target_role`, `job_url`, `note` (required non-empty), `template_name`, `resume_version`, `priority`
   - `status` (`new | contacted | followup_1_sent | followup_2_sent | replied | bounced | opted_out | paused`)
   - `do_not_contact` (`0 | 1`), `snooze_until`, `last_contacted_at`, `created_at`, `updated_at`
3. **`emails_sent`**
   - `id`, `contact_id` FK -> `contacts.id`, `company_id` FK -> `companies.id`
   - `step` (`0` initial, `1+` follow-up), `subject`, `body_text`
   - `message_id` (`UNIQUE`), `in_reply_to`, `references_header`, `provider_response`
   - `status` (`sending | sent | failed`), `error_message`, `created_at`, `sent_at`
   - Unique index `(contact_id, step) WHERE status IN ('sending', 'sent')` — mathematically prevents double-sends
4. **`replies`**
   - `id`, `contact_id` FK -> `contacts.id`, `emails_sent_id` FK -> `emails_sent.id`
   - `message_id` (`UNIQUE`), `in_reply_to`, `from_email`, `subject`, `snippet`
   - `classification` (`reply | bounce | auto_reply`)
   - `outcome` (`unknown | positive_referral | coffee_chat | declined | bounced | ooo`)
   - `received_at`, `synced_at`

---

## 3. Core Safety & Outreach Rules

- **Required personalization (`note`):** Zod rejects missing/too-short `note` and `jobUrl` on import.
- **Timezone-aware daily cap:** Daily send count queries `emails_sent` where `sent_at >= <start-of-day-in-dailyCapTimezone-as-UTC>`. No `'localtime'` dependency.
- **Recipient-timezone sending window:** Checks contact's `timezone` (falling back to `config.window.defaultRecipientTimezone`) against `days` + `startHour..endHour` (e.g., `07:00–11:00` recipient morning), with `--ignore-window` override.
- **Stuck `sending` row guard:** Startup checks for any `emails_sent.status = 'sending'` left behind by an unclean crash, refuses to retry them automatically, warns loudly to inspect Gmail Sent, and lets you resolve them via `amail resolve`.
- **Confirmation prompt:** `amail send` and `amail followup` print the exact batch (`name`, `email`, `company`, `template`, `note`) and prompt `Send these N emails? [y/N]` (`--yes` skips).
- **Follow-ups:** `maxSteps` defaults to `1` (polite bump after 4 business days, threaded via `In-Reply-To` & `References`, preceded by automatic `sync`).
- **Safe WAL backup:** `amail backup` calls Node's `database.backup()` (safe with WAL mode, unlike raw `cp`).

---

## 4. Implementation Chunks

1. **Chunk 1 — Clean setup, schema & `src/db.ts`**
   - Zod schemas (`env.ts`, `config.ts`, `contactImport.ts`), timezone helpers, and unified `src/db.ts` (`PRAGMA user_version = 1`, WAL mode, 4-table schema, stuck-row check, queries, safe `backup()`).
2. **Chunk 2 — Import, List & Status CLI**
   - `amail import <file.json>`, `amail list`, `amail mark`, `amail resolve`, `amail backup`, `amail stats`.
3. **Chunk 3 — Handlebars Templates, Anti-Spam Queue & Gmail Sender**
   - Handlebars (`strict: true, noEscape: true`) template loader + starter plain-text templates, `amail preview`, `amail doctor`, queue selection (daily cap, company concurrency/cooldown, recipient TZ window), jitter + `SIGINT` shutdown, confirmation prompt, `amail send`.
4. **Chunk 4 — Gmail IMAP Sync, Follow-Ups & Focused Tests**
   - `imapflow` + `mailparser` (`SINCE N days ago`, headers-first, `In-Reply-To`/`References`/sender/DSN bounce/OOO detection), `amail sync`, `amail followup`, and focused Vitest tests for template validation, cooldown & daily-cap selection, follow-up timing, and bounce/reply matching.

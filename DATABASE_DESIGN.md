# SVARAKSHIYA — Database Design Blueprint (PostgreSQL + Drizzle ORM)

> **Interactive ER Viewer:** Open [`er-diagram.html`](./er-diagram.html) in your browser to inspect all **39 tables** and click any table to highlight its relationships.

---

## 0. Key ID & Identity Decisions

- **Dual-Key Strategy (`bigint` PK + `uuid` `public_id`):**
  - Internal Primary Keys & Foreign Keys use compact **`bigint` (`GENERATED ALWAYS AS IDENTITY`)** for fast B-tree joins and easy admin/SQL debugging.
  - All API-exposed resources (`users`, `courses`, `modules`, `lessons`, `enrollments`, `assignments`, `submissions`, `channels`, `posts`, `comments`, `notifications`) expose **`public_id` (`uuid`, unique)** externally so sequential IDs (`/users/31`) and user counts can never be guessed or enumerated.
- **Global Audit & Soft-Delete Policy:**
  - Every table includes **`created_at`**, **`updated_at`**, and **`deleted_at`** (`timestamptz`), plus **`id`** (`bigint` PK) on all entity tables. Application code **never** executes hard `DELETE` queries—only `UPDATE ... SET deleted_at = NOW()`. Hard deletion is strictly manual via direct DB access.
  - Status transitions (e.g., `enrollments.status` moving to `EXPIRED` or `REJECTED`) automatically stamp `updated_at`.
  - Unique constraints on soft-deletable columns (`users.email`, `users.username`, `courses.slug`, `channels.slug`, etc.) use PostgreSQL **partial unique indexes** (`WHERE deleted_at IS NULL`) so deleted records don't block re-creation.
- **Identity, Profiles & Google OAuth:**
  - `users` stays lean for auth & access control: `username`, `email`, `phone`, nullable `password_hash` (for OAuth-only accounts), `is_active` (admin ban/suspend), `last_login_at`, and `deleted_at`.
  - `user_profiles` (1-to-1 with `users`) holds community/display details: `first_name`, `last_name`, `avatar_url`, `headline`, `bio`, `location`, `social_links` (`jsonb`), and `is_public`.
  - `oauth_accounts` maps `(provider, provider_account_id) -> user_id`, supporting **both** direct Google OAuth signup and safe late-linking (requiring existing password confirmation once before linking).

---

## 1. Full RBAC Model (`User <-> Role <-> Permission`)

- **Roles (`roles`)** carry a numeric **`rank`** for tier inheritance:
  - `Bronze (10) < Silver (20) < Gold (30) < Platinum (40) < Diamond (50)` (and `Moderator / Instructor / Admin (100)`).
  - Higher-tier roles inherit access to lower-tier resources (`user.maxRank >= required_rank`) while **Permissions (`permissions`)** control granular API endpoints, pages, and UI buttons (`courses:write`, `meetings:join`, `ui:vip_perks`, `channels:post`, etc.).
- **Backend Enforcement:** Every protected Fastify route checks `requirePermission(...)` / `min_role_rank` and filters DB queries server-side—unauthorized data is never returned.
- **Frontend Sync:** `GET /auth/me` returns `{ user, roles, permissions, maxRank }` so the UI can dynamically show/hide pages or buttons without hardcoding roles.

---

## 2. Sub-Diagrams (Mermaid)

### 2A. Auth & Full RBAC

```mermaid
erDiagram
    users ||--|| user_profiles : "profile"
    users ||--o{ oauth_accounts : "google/oauth"
    users ||--o{ refresh_tokens : "sessions"
    users ||--o{ auth_verifications : "one-time codes"
    users ||--o{ user_roles : "assigned"
    roles ||--o{ user_roles : "held by"
    roles ||--o{ role_permissions : "grants"
    permissions ||--o{ role_permissions : "granted to"
    permissions ||--o{ api_permissions : "guards route"

    users {
        bigint id PK
        uuid public_id UK
        text username UK
        text email UK
        text phone UK
        boolean is_active
        timestamptz email_verified_at "null until confirmed; set at creation for Google"
        integer failed_login_attempts "consecutive failures; cleared on a good password"
        timestamptz locked_until "escalating lock after 5; expires on its own"
        timestamptz last_login_at
        timestamptz deleted_at
    }
    auth_verifications {
        bigint id PK
        bigint user_id FK
        text purpose "signup | later password_reset, login"
        text channel "email | later sms, whatsapp"
        text destination "address or number it was sent to"
        text code_hash "bcrypt; the only copy in production"
        text dev_code "plain code, non-production delivery only, else null"
        timestamptz expires_at "10 minutes"
        timestamptz verified_at "null while outstanding"
        int attempts "5 wrong guesses burns the code"
        int send_count "5 codes max, 60s apart"
    }
    user_profiles {
        bigint user_id PK
        text first_name
        text last_name
        text headline
        text bio
        jsonb social_links
        boolean is_public
    }
    oauth_accounts {
        bigint id PK
        bigint user_id FK
        text provider "google"
        text provider_account_id
    }
    roles {
        bigint id PK
        text slug UK "bronze..diamond | admin"
        int rank "10..50 | 100"
    }
    permissions {
        bigint id PK
        text key UK "api/page/button key"
        text module
    }
    api_permissions {
        bigint id PK
        text method "GET | POST | PATCH | DELETE"
        text route_pattern "/api/v1/..."
        bigint permission_id FK
        boolean is_public
    }
    user_roles {
        bigint user_id PK
        bigint role_id PK
        timestamptz expires_at
    }
    role_permissions {
        bigint role_id PK
        bigint permission_id PK
    }
```

> **One-time codes.** `channel` is a column, not part of the table name: the
> code, the expiry and the abuse limits are the same whether it travels by
> email, SMS or anything added later, and only the sender differs. `purpose`
> keeps one table serving signup, password reset and whatever follows.
> `destination` records where the code actually went, so a code sent to an
> address the account has since changed cannot be confirmed by whoever holds
> the new one.
>
> A signup row exists only for an account created while `signup_otp_required`
> was on, and it is kept after use. Its presence — not `email_verified_at` — is
> what distinguishes "created under confirmation and not yet confirmed" from
> "existed before the feature", which is why turning the flag on cannot lock
> out earlier accounts. Google sign-in never creates one.
>
> Resending issues a **new** code and overwrites the hash, so the previous
> message stops working at once; `attempts` resets with it. The three counters
> guard three different things: `attempts` is brute force against the current
> code, `send_count` is total delivery cost per verification, `last_sent_at` is
> the cooldown between sends.
>
> `code_hash` is the only value verification ever compares, in every
> environment. `dev_code` is a read-only plaintext copy written only where
> `NODE_ENV` resolves delivery to something other than `email` (see
> `src/config/env.ts`), so an environment with no mailbox can read the code
> back. In production it is always null.

### 2B. LMS Core & Progress _(Assignments/Submissions Deferred)_

- **Creative Learning Psychology Decision:** For creative skills (Art, Stitching, Beautician), mandatory graded `assignments` and `submissions` create pressure, comparison anxiety, and kill creative freedom.
  - **Instead:** Lessons include an optional `practice_prompt` note, and learners voluntarily share their creations in a Community **Showcase** channel (`posts.post_type = 'showcase'`).
  - **Progress Tracking:** Handled via `lesson_progress` (`watched_seconds`, `scroll_percent`, `is_completed`).
  - `assignments` & `submissions` are **deferred** (kept in blueprint for future reference, excluded from initial migration).

```mermaid
erDiagram
    users ||--o{ enrollments : "enrolls"
    courses ||--o{ enrollments : "students"
    courses ||--o{ modules : "contains"
    modules ||--o{ lessons : "contains"
    users ||--o{ lesson_progress : "tracks"
    lessons ||--o{ lesson_progress : "completed by"
```

### 2C. Dynamic Community, RBAC Gates & Notifications

> `channel_read_states` is **drawn but does not exist**. There is no per-channel unread
> tracking anywhere: the only read state in the system is `notifications.is_read`, and
> `conversation_participants.last_read_at` covers direct messages only. Left on the diagram
> because it is still wanted, marked so it is not mistaken for shipped.

```mermaid
erDiagram
    courses ||--o{ sections : "course space"
    permissions ||--o{ sections : "section gate"
    sections ||--o{ channels : "organizes"
    courses ||--o{ channels : "channel gate"
    permissions ||--o{ channels : "read/post gate"
    channels ||--o{ posts : "contains"
    posts ||--o{ comments : "replies"
    posts ||--o{ likes : "liked"
    comments ||--o{ likes : "liked"
    users ||--o{ likes : "likes"
    users ||--o{ channel_read_states : "unread cursor — PLANNED, not built"
    channels ||--o{ channel_read_states : "tracked"
    users ||--o{ notifications : "bell alerts"
    channels ||--o{ channel_posts : "cross-posted into"
    posts ||--o{ channel_posts : "appears in"
    posts ||--o{ attachments : "files"
    lessons ||--o{ attachments : "files"
    users ||--o{ attachments : "uploaded"
    policies ||--o{ channels : "posting rules"

    channel_posts {
        bigint id PK
        bigint channel_id FK
        bigint post_id FK
        boolean is_pinned "pinning is per channel, not per post"
    }
    attachments {
        bigint id PK
        uuid public_id UK
        text target_type "lesson | post | comment"
        bigint target_id "no FK — target_type says which table"
        text title
        int position
        text bucket
        text object_key "path in the bucket; signed on demand"
        text file_name
        text mime_type
        bigint size_bytes
        bigint uploaded_by FK
    }
    policies {
        bigint id PK
        uuid public_id UK
        text slug UK
        text name
        text description
        text policy_type "what the config shape means"
        jsonb config "rules read by canUserPostInChannel"
    }
```

> `attachments.target_id` is a polymorphic pointer with no foreign key, so nothing at the
> database level stops a row outliving its target — see KNOWN_ISSUES 1.2.

### 2D. Entitlements, Programs & Payments

> The join tables below are what access-model Phase 3 reads **instead of** comparing
> `courses.min_role_rank` to the user's highest rank. Rank still decides access until that
> phase lands; these tables are populated and verified but not yet consulted. See
> [../ACCESS_MODEL_PLAN.md](../ACCESS_MODEL_PLAN.md).

```mermaid
erDiagram
    courses ||--o{ course_roles : "opened by"
    sections ||--o{ section_roles : "opened by"
    channels ||--o{ channel_roles : "opened by"
    roles ||--o{ course_roles : "opens"
    roles ||--o{ section_roles : "opens"
    roles ||--o{ channel_roles : "opens"
    programs ||--o{ program_roles : "grants on payment"
    roles ||--o{ program_roles : "granted by"
    programs ||--o{ payment_orders : "sold as"
    users ||--o{ payment_orders : "bought by"
    payment_orders ||--o{ payment_ledger : "money moved"
    users ||--o{ payment_audit_log : "gateway calls"
    workshop_registrations ||--o{ payment_audit_log : "gateway calls"
    users ||--o{ workshop_registrations : "granted access to"

    course_roles {
        bigint id PK
        bigint course_id FK
        bigint role_id FK "holding this role opens the course"
    }
    section_roles {
        bigint id PK
        bigint section_id FK
        bigint role_id FK
    }
    channel_roles {
        bigint id PK
        bigint channel_id FK
        bigint role_id FK
        text access "read | write — write is a separate row"
    }
    programs {
        bigint id PK
        uuid public_id UK
        text slug UK
        text title
        text kind "what is being sold: course, bundle, workshop"
        int price_paise
        int mrp_paise "strike-through price, nullable"
        text currency "INR"
        text registration_mode "open takes payment; closed collects interest"
        text pass_prefix "prefix of the pass issued on payment, e.g. SVK"
        int access_duration_days "null = no expiry"
        boolean is_active
        int sort_order
        jsonb metadata
    }
    program_roles {
        bigint id PK
        bigint program_id FK
        bigint role_id FK "granted when the order is fulfilled"
        int duration_days "overrides the program default for this role"
    }
    payment_orders {
        bigint id PK
        uuid public_id UK
        bigint program_id FK
        bigint user_id FK "null until the buyer has an account"
        text buyer_name
        text buyer_email
        text buyer_phone
        int amount_paise
        text currency
        text gateway "razorpay"
        text gateway_order_id
        text gateway_payment_id
        text status "pending | paid | failed | refunded"
        text receipt
        timestamptz paid_at
        jsonb metadata
    }
    payment_ledger {
        bigint id PK
        uuid public_id UK
        bigint order_id FK
        bigint user_id FK
        text entry_type "capture | refund | adjustment"
        int amount_paise "signed; a refund is negative"
        text gateway_payment_id
        text gateway_refund_id
        text note
        timestamptz created_at "append-only; never updated"
    }
    payment_audit_log {
        bigint id PK
        uuid public_id UK
        bigint user_id FK
        bigint registration_id FK
        text source "razor_payment"
        text action "create_order | verify | webhook | mark_failed"
        text razorpay_order_id
        text razorpay_payment_id
        int http_status
        jsonb request_json
        jsonb response_json
        timestamptz created_at
    }
    workshop_registrations {
        bigint id PK
        uuid public_id UK
        text program
        text program_title
        text full_name
        text email
        text whatsapp
        text skill_level
        int amount_inr
        text razorpay_order_id
        text razorpay_payment_id
        text status "pending | paid | failed"
        bigint user_id FK "the account the payment granted access to"
        text pass_id
        text failure_reason
        timestamptz paid_at
    }
```

> `workshop_registrations` predates `payment_orders` and still carries its own buyer and
> gateway columns. Phase 4 bridges it onto `payment_orders` + `payment_ledger` so there is one
> record of money taken, rather than two shapes to reconcile.

> A paid registration is given what it bought: the buyer's account is found by address or
> created unconfirmed, and every role in `program_roles` for that programme is attached.
> `user_id` records which account, so a paid seat that never became one is visible rather
> than silently lost.

### 2E. Direct Messaging

```mermaid
erDiagram
    conversations ||--o{ conversation_participants : "who is in it"
    conversations ||--o{ messages : "contains"
    users ||--o{ conversation_participants : "member of"
    users ||--o{ messages : "sent"
    courses ||--o{ conversations : "course-scoped thread"

    conversations {
        bigint id PK
        uuid public_id UK
        text kind "direct | later group, support"
        text title "null for direct"
        bigint course_id FK "null unless scoped to a course"
        timestamptz last_message_at "denormalised for inbox ordering"
        text last_message_preview "denormalised for the inbox list"
    }
    conversation_participants {
        bigint id PK
        bigint conversation_id FK
        bigint user_id FK
        text role "member | owner"
        timestamptz last_read_at "drives the unread badge"
    }
    messages {
        bigint id PK
        uuid public_id UK
        bigint conversation_id FK
        bigint sender_id FK
        text body
    }
```

### 2F. Platform Config & Mail

```mermaid
erDiagram
    users ||--o{ feature_flags : "last changed by"
    users ||--o{ app_preferences : "last changed by"
    users ||--o{ templates : "last changed by"

    feature_flags {
        bigint id PK
        text key UK "e.g. signup_otp_required"
        text value "stored as text, read through value_type"
        text value_type "boolean | string | number | json"
        text description
        bigint updated_by FK
    }
    app_preferences {
        bigint id PK
        uuid public_id UK
        text key UK "e.g. email_from_address"
        text value
        text value_type "string | number | boolean | json | template_key"
        text description
        bigint updated_by FK
    }
    templates {
        bigint id PK
        text key UK "e.g. signup_verification_code"
        text name
        text channel "email | sms | whatsapp"
        text subject "null for sms"
        text body_html
        text body_text
        text external_template_id "provider-side id, where one exists"
        jsonb variables "names the body expects"
        boolean is_active
        bigint updated_by FK
    }
```

> Both config tables are seeded with `onConflictDoNothing`, so a deploy never overwrites a
> value set by hand. The flip side: changing a seeded default in code has **no effect** on an
> environment where the key already exists — it has to be updated there directly.

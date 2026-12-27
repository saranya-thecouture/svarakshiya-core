# SVARAKSHIYA — Database Design Blueprint (PostgreSQL + Drizzle ORM)

> **Interactive ER Viewer:** Open [`er-diagram.html`](./er-diagram.html) in your browser to inspect all **21 tables** and click any table to highlight its relationships.

---

> **Not yet in this document:** the access-model tables (`course_roles`,
> `section_roles`, `channel_roles`, `programs`, `program_roles`,
> `payment_orders`, `payment_ledger`) are specified in
> [../ACCESS_MODEL_PLAN.md](../ACCESS_MODEL_PLAN.md) and should be folded in here
> once that work finishes. The workshop tables are also missing.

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
    users ||--o{ channel_read_states : "unread cursor"
    channels ||--o{ channel_read_states : "tracked"
    users ||--o{ notifications : "bell alerts"
```

# SVARAKSHIYA Core (`svarakshiya-core`) — AI Agent Instructions

> **Source of Truth:** This file defines the mandatory rules for **all AI coding agents** (Antigravity/Gemini, Claude Code, Codex, Cursor, etc.) working in `svarakshiya-core`.

---

## 1. Locked Tech Stack (Do NOT Suggest Alternatives)

- **Runtime:** **Node.js `22.23.5`** (`22.x LTS`) — NEVER use `bun --bun` as the server runtime.
- **Package Manager:** **Bun (`>= 1.4.0`)** — Use `bun install --frozen-lockfile`, `bun add`, `bunx`. NEVER use `npm install`, `yarn`, or `pnpm`.
- **Language & Framework:** **TypeScript** (strict mode) + **Fastify** (`fastify-type-provider-zod` + `@fastify/swagger`). Do NOT switch to Express.
- **Database & ORM:** **PostgreSQL 16** + **Drizzle ORM** (`drizzle-orm` + `pg` + `drizzle-kit`). Do NOT switch to Prisma.
  - **REJECTED:** MongoDB, MySQL, Redis as primary DB, Cassandra, Neo4j.
- **API Contract:** **Zod** schemas on routes auto-generating **`openapi.json`** (single source of truth for `svarakshiya-web` and future mobile apps).
- **Auth:** Stateless **JWT Access Token + Refresh Token** + **RBAC** enforced on every protected route.
- **Video Streaming:** **Bunny Stream** (or Cloudflare Stream) with **HLS + Backend-Signed Short-Lived URLs** after RBAC verification.
  - **REJECTED:** YouTube Unlisted/Private embeds, raw S3/Supabase Storage MP4 streaming.
- **Architecture:** **Modular Monolith** over REST/JSON in a **Separate Repo** (`svarakshiya-core`).
  - **REJECTED:** Go, Python/FastAPI, Monorepo, Microservices/gRPC for MVP.

---

## 2. Coding & Git Standards

1. **Formatting & Types:** All code must pass Prettier (`bun run format:check`), ESLint (`bun run lint`), and TypeScript (`bun run typecheck`).
2. **Validation First:** Every API endpoint must validate `body`, `params`, and `query` using **Zod** schemas and export OpenAPI metadata.
3. **RBAC Enforcement:** Never trust client-sent `userId` or `role`. Always derive identity from the verified JWT and check course/channel permissions in PostgreSQL.
4. **Global Soft-Delete Only:** Never perform hard `db.delete(...)` in application code. All entity tables use `deleted_at` (`SET deleted_at = NOW()`), and all read queries must filter `deleted_at IS NULL`.
5. **No Secret Leaks:** Never commit `.env` files. Update `.env.example` whenever adding a new environment variable.
6. **Pre-Commit & Pre-Push:** Never bypass Husky hooks (`--no-verify`). Fix all lint/type errors before committing or pushing.

---

## 3. Available Skills & Quick Scripts

- `.agents/skills/local-infra/SKILL.md` — Local Docker PostgreSQL 16 + MinIO commands (`bun run db:up`, `bun run db:psql`, `bun run db:reset`).
- `.agents/skills/code-quality-check/SKILL.md` — Run formatting, linting, and TypeScript checks (`bun run check`) before finishing any task.

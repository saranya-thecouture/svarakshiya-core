---
trigger: always_on
---

# Project Guardrails (`svarakshiya-core`)

- Never suggest or introduce rejected technologies: MongoDB, MySQL, Go, Python/FastAPI, Next.js, Monorepo, or Bun as a server runtime (`--bun`).
- Always use **Bun** (`bun install`, `bun add`, `bunx`) for package management and **Node.js `22.23.5`** as the runtime.
- Always validate API inputs/outputs with **Zod** and keep `openapi.json` up to date.
- Always enforce **RBAC** server-side using PostgreSQL before returning course content, community channel posts, or signed HLS video URLs.
- Never run hard `DELETE` (`db.delete`) in application code—always soft-delete via `deleted_at` and filter `deleted_at IS NULL` on reads.
- Run `bun run format:check`, `bun run lint`, and `bun run typecheck` before concluding any code task.

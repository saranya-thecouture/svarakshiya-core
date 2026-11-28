---
name: local-infra
description: Commands and connection details for local Docker infrastructure (PostgreSQL 16 and MinIO S3 storage) in svarakshiya-core. Use instead of searching for Docker or DB commands.
---

# Local Infrastructure & Dev Scripts (`svarakshiya-core`)

Use the built-in `package.json` scripts instead of guessing container names or connection strings:

## Docker Services (`docker-compose.yml`)

| Service              | Container              | Ports                     | Credentials / Notes                                                |
| :------------------- | :--------------------- | :------------------------ | :----------------------------------------------------------------- |
| **PostgreSQL 16**    | `svarakshiya-postgres` | `5432`                    | DB: `svarakshiya_db`, User/Pass: `postgres`/`postgres`             |
| **MinIO (Local S3)** | `svarakshiya-minio`    | `9000` (API), `9001` (UI) | User/Pass: `minioadmin`/`minioadmin`, Bucket: `svarakshiya-assets` |

## Standard Commands

- **Start local DB & MinIO:** `bun run db:up`
- **Check container health:** `bun run db:ps`
- **Stop containers (keep data):** `bun run db:down`
- **Wipe & reset DB + storage volumes:** `bun run db:reset`
- **Open PostgreSQL shell:** `bun run db:psql`
- **Tail Postgres logs:** `bun run db:logs`
- **Run all quality checks (format + lint + tsc):** `bun run check`

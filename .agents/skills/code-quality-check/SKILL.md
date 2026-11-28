---
name: code-quality-check
description: Run Prettier formatting check, ESLint, and TypeScript typechecking before completing any code change or git commit/push.
---

# Code Quality Check

Before marking any coding task complete, run the following checks in order:

1. **Format Check (Prettier):**

   ```bash
   bun run format:check
   ```

   If formatting issues are found, auto-fix them with:

   ```bash
   bun run format
   ```

2. **Lint Check (ESLint):**

   ```bash
   bun run lint
   ```

3. **TypeScript Typecheck:**
   ```bash
   bun run typecheck
   ```

Do not use `git commit --no-verify` or `git push --no-verify` to bypass automated hooks.

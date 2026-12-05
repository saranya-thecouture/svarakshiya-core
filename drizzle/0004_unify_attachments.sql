UPDATE "attachments" AS a
SET
  "target_type" = CASE
    WHEN ca."lesson_id" IS NOT NULL THEN 'lesson'
    WHEN ca."module_id" IS NOT NULL THEN 'module'
    ELSE 'course'
  END,
  "target_id" = COALESCE(ca."lesson_id", ca."module_id", ca."course_id"),
  "title" = ca."title",
  "position" = ca."position"
FROM "course_attachments" AS ca
WHERE ca."attachment_id" = a."id" AND ca."deleted_at" IS NULL;--> statement-breakpoint
INSERT INTO "channel_posts" ("channel_id", "post_id", "is_pinned")
SELECT p."channel_id", p."id", p."is_pinned"
FROM "posts" AS p
WHERE p."deleted_at" IS NULL
ON CONFLICT DO NOTHING;--> statement-breakpoint
DROP TABLE "course_attachments" CASCADE;
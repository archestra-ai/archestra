-- One `usage` permission covers the Usage page, and the Client connections log
-- is gone (connects and disconnects are in the audit log).
--
-- Custom roles store their permissions as JSON text, so they are rewritten:
--   llmCost                -> usage, same actions
--   clientConnection:admin -> usage:read, as Adoption became the Usage page
--   clientConnection:read  -> dropped; the holder's own connection events
--                             are no longer listed anywhere
WITH current AS (
  SELECT id, permission::jsonb AS p
  FROM organization_role
  WHERE permission::jsonb ?| array['llmCost', 'clientConnection']
),
merged AS (
  SELECT
    id,
    p,
    (
      SELECT COALESCE(jsonb_agg(DISTINCT action), '[]'::jsonb)
      FROM (
        SELECT jsonb_array_elements_text(p->'usage') AS action
        WHERE jsonb_typeof(p->'usage') = 'array'
        UNION ALL
        SELECT jsonb_array_elements_text(p->'llmCost') AS action
        WHERE jsonb_typeof(p->'llmCost') = 'array'
        UNION ALL
        SELECT 'read' AS action
        WHERE p->'clientConnection' @> '["admin"]'::jsonb
      ) AS actions
    ) AS usage_actions
  FROM current
)
UPDATE organization_role AS role
SET permission = (
    (merged.p - 'llmCost' - 'clientConnection')
    || CASE
      WHEN merged.p ?| array['usage', 'llmCost']
        OR jsonb_array_length(merged.usage_actions) > 0
      THEN jsonb_build_object('usage', merged.usage_actions)
      ELSE '{}'::jsonb
    END
  )::text,
  updated_at = now()
FROM merged
WHERE role.id = merged.id;
--> statement-breakpoint
-- The two built-in Client connections roles are removed. Role assignments are
-- comma-separated role ids:
--   fixed:client-connections:admin  -> fixed:llm-costs:reader (Usage Reader)
--   fixed:client-connections:reader -> dropped
-- Each list keeps its order and loses duplicates; one left empty falls back
-- to the plain member role.
UPDATE "member" SET "role" = COALESCE((
  SELECT string_agg(kept.r, ',' ORDER BY kept.ord)
  FROM (
    SELECT CASE t.r WHEN 'fixed:client-connections:admin' THEN 'fixed:llm-costs:reader' ELSE t.r END AS r,
      min(t.ord) AS ord
    FROM unnest(string_to_array("member"."role", ',')) WITH ORDINALITY AS t(r, ord)
    WHERE t.r <> 'fixed:client-connections:reader'
    GROUP BY 1
  ) AS kept
), 'member')
WHERE "role" LIKE '%fixed:client-connections:%';
--> statement-breakpoint
UPDATE "invitation" SET "role" = COALESCE((
  SELECT string_agg(kept.r, ',' ORDER BY kept.ord)
  FROM (
    SELECT CASE t.r WHEN 'fixed:client-connections:admin' THEN 'fixed:llm-costs:reader' ELSE t.r END AS r,
      min(t.ord) AS ord
    FROM unnest(string_to_array("invitation"."role", ',')) WITH ORDINALITY AS t(r, ord)
    WHERE t.r <> 'fixed:client-connections:reader'
    GROUP BY 1
  ) AS kept
), 'member')
WHERE "role" LIKE '%fixed:client-connections:%';
--> statement-breakpoint
UPDATE "service_accounts" SET "role" = COALESCE((
  SELECT string_agg(kept.r, ',' ORDER BY kept.ord)
  FROM (
    SELECT CASE t.r WHEN 'fixed:client-connections:admin' THEN 'fixed:llm-costs:reader' ELSE t.r END AS r,
      min(t.ord) AS ord
    FROM unnest(string_to_array("service_accounts"."role", ',')) WITH ORDINALITY AS t(r, ord)
    WHERE t.r <> 'fixed:client-connections:reader'
    GROUP BY 1
  ) AS kept
), 'member')
WHERE "role" LIKE '%fixed:client-connections:%';

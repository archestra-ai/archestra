-- One `usage` permission covers the Usage page. It replaces `llmCost`, under
-- the same `read` action. Client connections move back under `log`: `read`
-- shows your own connection events, `admin` everyone's.
--
-- Built-in roles get this from code. Custom roles store their permissions as
-- JSON text, so they are rewritten here:
--   llmCost                -> usage, same actions
--   clientConnection:read  -> log:read, the holder's own events
--   clientConnection:admin -> usage:read, how much each client is used
-- clientConnection:admin does not become log:admin, which would also open
-- every member's LLM and MCP logs.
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
    ) AS usage_actions,
    (
      SELECT COALESCE(jsonb_agg(DISTINCT action), '[]'::jsonb)
      FROM (
        SELECT jsonb_array_elements_text(p->'log') AS action
        WHERE jsonb_typeof(p->'log') = 'array'
        UNION ALL
        SELECT 'read' AS action
        WHERE p->'clientConnection' @> '["read"]'::jsonb
      ) AS actions
    ) AS log_actions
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
    || CASE
      WHEN merged.p ? 'log' OR jsonb_array_length(merged.log_actions) > 0
      THEN jsonb_build_object('log', merged.log_actions)
      ELSE '{}'::jsonb
    END
  )::text,
  updated_at = now()
FROM merged
WHERE role.id = merged.id;

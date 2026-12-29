-- Deleting a user, or removing a member from an organization, used to leave
-- every permission grant that named them behind: grants are JSON, so no
-- foreign key took them along. Such a grant reaches no one, shows as an
-- unavailable recipient in the permissions editor, and makes every save of
-- that policy fail until it is removed by hand. This removes the grants to
-- people who are no longer members of the policy's organization. A user the
-- identity provider deactivated is still a member and keeps theirs.
UPDATE resource_permission_policies p
SET grants = coalesce((
    SELECT jsonb_agg(entry ORDER BY position)
    FROM jsonb_array_elements(p.grants) WITH ORDINALITY AS entries(entry, position)
    WHERE entry->'subject'->>'type' IS DISTINCT FROM 'user'
      OR EXISTS (
        SELECT 1 FROM member m
        WHERE m.organization_id = p.organization_id
          AND m.user_id = entry->'subject'->>'id'
      )
  ), '[]'::jsonb),
  revision = p.revision + 1,
  updated_at = now()
WHERE EXISTS (
  SELECT 1 FROM jsonb_array_elements(p.grants) AS entry
  WHERE entry->'subject'->>'type' = 'user'
    AND NOT EXISTS (
      SELECT 1 FROM member m
      WHERE m.organization_id = p.organization_id
        AND m.user_id = entry->'subject'->>'id'
    )
);

-- Who may manage a team used to be the "admin" role of one of its members. It
-- is a permission grant on the team now, as it is for other objects: this
-- writes the grants that keep everyone's access as it was. The role columns
-- stay, unused, so servers of the previous release keep working during a
-- rolling upgrade.

-- The admin roles reach every team, as they do every other kind of object.
-- Written at `*`, where the grant shows as inherited on each team and also
-- covers teams created later. An organization created after this migration
-- gets the same row from its own setup.
INSERT INTO resource_permission_policies (organization_id, resource, scope, grants, legacy_sharing_migrated)
SELECT o.id, 'team', '*',
  jsonb_build_array(
    jsonb_build_object(
      'subject', jsonb_build_object('type', 'role', 'id', 'admin'),
      'actions', '["read", "update", "delete", "manage-permissions"]'::jsonb
    ),
    jsonb_build_object(
      'subject', jsonb_build_object('type', 'role', 'id', 'platform_admin'),
      'actions', '["read", "update", "delete", "manage-permissions"]'::jsonb
    )
  ),
  true
FROM organization o
ON CONFLICT (organization_id, resource, scope) DO NOTHING;
--> statement-breakpoint

-- Each team gets a policy of its own. A team admin could edit the team, its
-- members and its synced groups, and could not delete it: that is "Can edit".
-- A team with no admin gets an empty policy, so every team has one.
INSERT INTO resource_permission_policies (organization_id, resource, scope, grants, legacy_sharing_migrated)
SELECT t.organization_id, 'team', t.id,
  COALESCE(
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'subject', jsonb_build_object('type', 'user', 'id', tm.user_id),
          'actions', '["read", "update"]'::jsonb
        )
        ORDER BY tm.user_id
      )
      FROM team_member tm
      WHERE tm.team_id = t.id AND tm.role = 'admin'
    ),
    '[]'::jsonb
  ),
  true
FROM team t
-- A permission scope is a UUID, which every team id is.
WHERE t.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
ON CONFLICT (organization_id, resource, scope) DO NOTHING;

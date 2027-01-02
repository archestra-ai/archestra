# Kit

The curated component library for the redesigned pages under `/next`. Pages
there build only from these components; lint refuses `@/components/ui/*` and
the app's older dialogs and empty states in `app/next` and here. If a page
needs something the kit lacks, add it to the kit first. One job, one
component: variants, not copies.

Colours come from `palette.css` (active under `html.kit-palette`).

## Page

| Component | File | Use |
| --- | --- | --- |
| `PageBar` | `page-header.tsx` | Full-width top row: a list page's title, or a back pill, plus `actions`; the primary button goes in `primaryAction`, which is always last on the right |
| `RecordStepper` | `record-stepper.tsx` | "2 / 7 ↓ ↑" in a `PageBar` to step through the list a record came from; J and K too |
| `PageTitle`, `TitleInput` | `page-header.tsx` | A record's 24px name (editable in place), error and chips |
| `PAGE_COLUMN_CLASS` | `page-header.tsx` | The centred content column |
| `DashboardPage` | `dashboard-page.tsx` | A dashboard (Usage, Logs, Nocturne): page bar with time range, one filter and a ⋯ menu; 2–4 number tiles with change on the previous period; up to 4 charts; one full-width table. Wide (up to 1440px); takes data, not layout |
| `DashboardChart` | `dashboard-chart.tsx` | A dashboard's chart card: title, "?" help, line, bar or stacked bar over time or names, legend from two series; colours `--series-1`…`8` in fixed order, `slot` keeps a series' colour |
| `HOVER_BAND_CLASS` | `hover-band.ts` | The page's margins beside a block count as pointing at it; built into `PageTitle` and stacked `Section`s |
| `Section`, `SectionStack` | `section.tsx` | A named part of a record's page; closed lists show their add row, closed facts a `FactCard` |
| `SectionTitle` | `section.tsx` | The same name on its own, for a list with buttons or a link beside it |
| `TextLink` | `text-link.tsx` | A 14px link that stands on its own, such as beside a `SectionTitle` |
| `SaveBar` | `save-bar.tsx` | Sticky bar for unsaved changes, or Cancel and Create on a New page; Enter saves |
| `UnsavedPageGuard` | `unsaved-page-guard.tsx` | "Leave without saving?" on in-app navigation |
| `SetupSteps` | `setup-steps.tsx` | "Complete setup": the golden path's open steps, first one primary; replaces the empty state |
| `PageTabs` | `tabs.tsx` | A page's tabs and sub-pages as plain words on the left, the current one on a grey fill, of `PageBar` (`tabs` prop); first is always Overview (chat puts its name there, `lead`); links with `href` |
| `TitleInput` `prefix`, `mono` | `page-header.tsx` | Fixed text before an editable name ("auto:") |

## Content

| Component | File | Use |
| --- | --- | --- |
| `Card` | `card.tsx` | The white block everything sits in |
| `FactCard`, `EditCard` | `card.tsx` | Facts with a hover Edit; the editor it opens, with Cancel |
| `RowList`, `RowListItem`, `RowListAdd` | `row-list.tsx` | A list in a card: rows, controls that wait for hover, "+ Add" at the foot; `handle` + `ROW_HANDLE_CLASS` and `highlighted` for drag and drop; `href` makes a row a link to its page (hover fill, chevron), as on the Settings overview; `onOpen` does the same for a row that opens a dialog; `wrap` puts the trailing buttons under the text on a narrow row |
| `RowCard`, `CardRow` | `row-card.tsx` | Rows that are a name over a value (base URL, key, password); `wrap` for chips or a sentence |
| `Disclosure` | `disclosure.tsx` | A row that opens help under it ("How to connect") |
| `DisclosureLine` | `disclosure.tsx` | One quiet line in running content that opens more under it: what an agent did in a chat |
| `DisclosureCard` | `disclosure.tsx` | A card whose header folds it to one line with a `summary`; `highlighted` as a drop target |
| `Chip`, `CHIP_TRIGGER_CLASS` | `chip.tsx` | A fact in a few words; a picker trigger that reads as one; `success`, `warning`, `info` statuses with `dot` (or `dot="hollow"` for off) |
| `Notice` | `notice.tsx` | Info, warning, error or success strip |
| `EmptyCard` | `empty-card.tsx` | A list with nothing in it yet |
| `LoadError` | `load-error.tsx` | A failed load: page-size card or inline notice, with Retry |
| `Skeleton`, `Spinner` | `skeleton.tsx` | A placeholder in the shape of what loads; a spinner for work with no shape yet |
| `StatGrid`, `Stat` | `stat.tsx` | A row of figures in one card, body size, "–" while pending |
| `Progress`, `Meter` | `progress.tsx` | Progress toward done; a share of a whole ("75%" over a thin bar) |
| `ShareBar` | `share-bar.tsx` | Stacked share bars per row with a legend (tier split), no chart library |
| `IconStack` | `icon-stack.tsx` | Overlapping logos with names on hover, "+3" for the rest |
| `Avatar` | `avatar.tsx` | A person's or owner's picture, with a fallback |
| `Truncate` | `truncate.tsx` | One line cut off with "…"; when cut, hover shows the whole text |
| `NavProvider`, `NavList`, `NavLabel`, `NavRow`, `NavAreaSwitch`, `NavPanel` | `nav.tsx` | The app sidebar: `NavAreaSwitch` holds the `variant="area"` rows, the current one on a grey selection (strong, semibold) that slides between rows; `NavPanel` is the panel in the page colour (no border) under it with the area's list, fading in 8px the way the selection moved; inside it 32px rows 4px apart, grey fill on the current page only; 12px muted group labels (16px above, 4px below), "Beta" as muted text; icon-only with tooltips when collapsed |
| `Kbd` | `kbd.tsx` | A key in a shortcut hint |
| `CodeBlock`, `CopyButton` | `copy-button.tsx` | Code to copy (masked secrets, pending, Retry); the one copy icon button |
| `Steps`, `Step`, `Stepper` | `steps.tsx` | Numbered steps down the page; where a multi-step dialog is |
| `TileGrid`, `Tile` | `tile.tsx` | Equal compact cards in a grid (pinned items, ways to give an agent work): chips at rest, actions on hover |
| `SmallTileGrid`, `SmallTile` | `tile.tsx` | Small upright cards for things known by their icon (pinned apps and projects); the whole card opens it |

## Controls

| Component | File | Use |
| --- | --- | --- |
| `Button` | `button.tsx` | The one button: primary, secondary, ghost, destructive |
| `Field`, `Input`, `Textarea`, `Label` | `field.tsx` | Form fields with their label, error and `help` tip; `Input` `prefix` / `suffix` ("$", "/ day"); `secret` for app secrets (masked, no password managers; `Textarea` too, unmasked) |
| `Select` | `select.tsx` | Single or multiple choice, with search past seven options; `allowCustom` for typed values, option `badge`; `action` for one command under the options ("Make owner"); `wide` for a narrow row trigger whose options need room |
| `SegmentedControl` | `segmented-control.tsx` | One of a few short choices, as a radio group |
| `ChoiceCards` | `choice-card.tsx` | One of a few choices that each need a sentence (All or Manual), as a radio group; `multiple` for any number of them (an OAuth client's APIs), as checkboxes |
| `ChoiceCard`, `ChoiceGrid` | `choice-card.tsx` | A big card that starts something ("Git repository") |
| `HelpTip` | `help-tip.tsx` | A "?" that explains a label on hover or keyboard focus, never on script focus |
| `PlainButton` | `button.tsx` | A bare button for surfaces that don't look like one (a card, a "?") |
| `Checkbox`, `Switch` | `checkbox.tsx`, `switch.tsx` | On and off |
| `Menu` and parts | `menu.tsx` | A dropdown of actions; `MenuItem` `reason` keeps a refused action listed and says why |
| `Popover` and parts | `popover.tsx` | A floating panel anchored to a trigger |
| `Tooltip` | `tooltip.tsx` | Secondary facts on hover or focus |
| `Dialog`, `ConfirmDialog` | `dialog.tsx` | A modal (sm to xl, `fixedHeight` for steps), header and footer set apart by space, no rules; the one confirm shape, with `confirmDelayMs` and `confirmDisabled` |
| `FilterBar` and parts | `filter-bar.tsx` | Search, one Filter button, removable chips; without `search` for lists the server can't search (a record's runs). Choice options take a grey `description` and a `hint` (match counts) |

## Lists

| Component | File | Use |
| --- | --- | --- |
| `TableCard`, `Table`, `TableHeader`, `Th`, `TableBody`, `Tr`, `Td` | `table.tsx` | A list page's table in a card; `Th` `sort`; columns drop with `hidden @lg:table-cell` on both `Th` and `Td`; `Th` `leading` holds the select-all box, `Td` `muted` a count or date |
| `TableSelectAll`, `TableRowSelect`, `TABLE_ROW_ACTION_CLASS` | `table.tsx` | The select column (icon turns into a box on hover); row actions that wait for hover |
| `TableRowName`, `TableRowNote` | `table.tsx` | A row's name (a link with `href`) and the 12px line under it (`tone="danger"` for a problem) |
| `TableEmpty` | `table.tsx` | A filter that matches nothing, with the way back |
| `Pagination` | `pagination.tsx` | The card's foot row; "Rows per page" leaves on a narrow card |
| `SelectionBar`, `SelectionAction` | `selection-bar.tsx` | "3 selected", Select all N, Clear and actions, in a `FilterBar`'s `trailing` |

Some shared app
components (the create form's access list, the models picker, budget fields)
take `variant="kit"` or `variant="card"` to draw with these parts on `/next`:
`LlmProviderApiKeyDropdown` (`triggerVariant="kit"`), `LlmModelSearchableSelect`
(`variant="kit"`), and the agent quick-edit views inside
`QuickEditVariantProvider variant="kit"`.

Shared list helpers for `/next` lists: `components/list-filters/`
(`useLabelsFilterCategory`, `useSubjectFilterCategory`,
`useStatusFilterCategory`, `useAccessFilterCategories` for the access,
shared-with and owner filters) and `lib/hooks/use-list-order.ts`
(`useRememberListOrder`, `useListNeighbours` for `RecordStepper`).

## Access

The one Access editor, in `access/`. It is kit everywhere, old pages too.

| Component | File | Use |
| --- | --- | --- |
| `ResourcePermissions` | `access/resource-permissions.tsx` | Who can reach one object, or every object of a kind (`scope="*"`), and at what level; saves through its host, a dialog's footer or its own `SaveBar` |
| `ResourcePermissionsDialog` | `access/resource-permissions.tsx` | The editor as a short-edit `Dialog`: page-wide permissions, or one shared object |
| `InheritedAccessNote` | `access/resource-permissions.tsx` | The access every object of the kind gives anyway, as one muted line |
| `ResourceListActions` | `access/resource-list-actions.tsx` | A list page's Permissions button (one per kind) and its ⋯ menu |
| `AccessLevelSelect` | `access/access-level-select.tsx` | A grant row's level: plain text until the section is pointed at; "Make owner" under the levels |
| `EnvironmentAccessSelect` | `access/environment-access-select.tsx` | An environment grant's level, with the kinds "Can use" deploys beneath it |
| `ResourceAccessAddField` | `access/resource-access-add-field.tsx` | "Add access": the add row of a grant list, with a recipient search |
| `AudienceChip`, `AccessAudienceAside` | `access/audience-chip.tsx` | Who an object reaches (Personal, Team-wide, Org-wide), with its owner; the chip and lock beside "Who can use it" |
| `SettingsLink` | `settings-link.tsx` | A link into Settings that is plain text for readers who can't open Settings |

Levels and their icons (`access/permission-levels.ts`) and the recipient
search (`access/use-recipient-picker.ts`) render nothing; old pickers share
them.

## Still drawn with the old UI

`/next` pages are kit, but these shared components inside them still render
`components/ui`. They stay for now so nothing is rewritten at once. The goal
is kit all the way down: give each a kit version (or a `variant="kit"`) and
cross it off here. Most used first.

- Labels editor (`agent-labels`, `label-tags`): agents, gateways, keys
- Icon picker (`agent-icon-picker`): agents, gateways, skills, plugins
- Create API key dialog and form (`create-llm-provider-api-key-dialog`,
  `llm-provider-api-key-form`): model providers, model pools, auto routing
- Owner picker (`remote-user-select`), provider-key filter
  (`provider-key-filter-select`), permanent delete (`permanent-delete`)
- Agent form (`agent-form`): MCP gateway settings, agent "More settings"
- Edit model dialog (`app/llm/models/_parts/edit-model-dialog`), subscription
  reconnect notice: Models Catalog
- Git setup (`git/git-*-step`, `git-source-edit-dialog`,
  `repository-read-notice`): skills, plugins
- Agent dialogs: clone, version history, import, Slack bot edit
- Schedules (`scheduled-tasks/agent-schedules-section`)
- Time range picker (`time-range-picker/time-range-picker`): Usage
- Connect steps and guide (`llm-connect-steps`, `virtual-key-connection-guide`)
- Personal Settings: token dialog (`teams/token-manager-dialog`), two-factor
  enrollment steps (`two-factor/two-factor-enrollment`), read-only permission
  list (`roles/permission-list.ee`), expiry picker
  (`expiration-date-time-field`), credential dialogs
  (`runtime-credential-definition-dialog`, `runtime-credential-connection-dialog`)
- Users and Service accounts: remove-user dialog
  (`app/settings/users/_parts/remove-user-dialog`), refused-role notice
  (`role-assignment-blocked-notice`), agent picker (`agent-selector`),
  federated credentials (`federated-credentials-section`), expiry picker in
  Create API key. Kit already: `roles/kit-role-select`,
  `assigned-roles` with `variant="kit"`
- Guardrails: battery dialog (`BatteryEditDialog` in
  `openappa/_parts/batteries-panel`), GitHub sync setup
  (`github-sync-setup-dialog`), Git source form (`OpenAppaSourceForm`),
  Self-Service setup (`self-service-setup-dialog`), Finish setup wizard, effective and battery
  policy views (`effective-policy-view`, `battery-policy-source-view`), and the
  Validations pages' bodies (`app/openappa/validation/*`, in a kit shell)
- Knowledge settings: add-key dialog
  (`app/settings/knowledge/_parts/add-knowledge-key-dialog`), text-only
  embedding notice (`knowledge/_parts/embedding-model-image-support-notice`)
- Environments: delete with reassign
  (`app/mcp/registry/_parts/delete-environment-dialog`)
- MCP settings: create and edit runtime tier
  (`app/settings/mcp/_parts/mcp-runtime-tier-dialog`)
- Identity providers: each section's body on a sign-in provider's page
  (`app/settings/identity-providers/_parts/oidc-config-form.ee`,
  `saml-config-form.ee`, role mapping, team sync, tool access, sign-in data
  tester), in kit sections
- Appearance: Markdown editor (`editor`, Monaco) in the guide page dialog,
  announcement expiry (`credential-billing/expiry-select`), announcement preview
  (`site-announcement`)
- Teams: team sync tab (`teams/team-sync-section.ee`), labels editor
- Roles: built-in roles dialog (`roles/built-in-roles-dialog.ee`), person
  picker in Debug a role (`remote-user-select`)
- Agents settings: blocked-default badge and its dialog
  (`app/settings/agents/_parts/default-model-blocked-badge`)
- Runtimes: tier dialog (`app/settings/agents/_parts/runtime-tier-dialog`),
  runtime editors (`RuntimeTemplateDialogs` in
  `settings/runtime-template-section`)
- Connect page settings: a client's provider keys in its dialog (`ClientKeys`
  in `app/settings/connection/_parts/available-agents-list`)
- Messaging channels: provider bodies run in a kit frame through
  `ChannelVariantProvider` (setup steps, sections, panels, mode tiles,
  Advanced, channel table are kit); still old: Slack bot rows and dialogs,
  setup dialogs of every provider, channel details dialog, Jira and Email
  inner sections

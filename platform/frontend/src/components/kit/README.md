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
| `PageBar` | `page-header.tsx` | Full-width top row: a list page's title, or a back pill, plus actions |
| `RecordStepper` | `record-stepper.tsx` | "2 / 7 ↓ ↑" in a `PageBar` to step through the list a record came from; J and K too |
| `PageTitle`, `TitleInput` | `page-header.tsx` | A record's 24px name (editable in place), error and chips |
| `PAGE_COLUMN_CLASS` | `page-header.tsx` | The centred content column |
| `Section`, `SectionStack` | `section.tsx` | A named part of a record's page; closed lists show their add row, closed facts a `FactCard` |
| `SaveBar` | `save-bar.tsx` | Sticky bar for unsaved changes, or Cancel and Create on a New page; Enter saves |
| `UnsavedPageGuard` | `unsaved-page-guard.tsx` | "Leave without saving?" on in-app navigation |

## Content

| Component | File | Use |
| --- | --- | --- |
| `Card` | `card.tsx` | The white block everything sits in |
| `FactCard`, `EditCard` | `card.tsx` | Facts with a hover Edit; the editor it opens, with Cancel |
| `RowList`, `RowListItem`, `RowListAdd` | `row-list.tsx` | A list in a card: rows, controls that wait for hover, "+ Add" at the foot |
| `RowCard`, `CardRow` | `row-card.tsx` | Rows that are a name over a value (base URL, key) |
| `Disclosure` | `disclosure.tsx` | A row that opens help under it ("How to connect") |
| `Chip`, `CHIP_TRIGGER_CLASS` | `chip.tsx` | A fact in a few words; a picker trigger that reads as one |
| `Notice` | `notice.tsx` | Info, warning, error or success strip |
| `EmptyCard` | `empty-card.tsx` | A list with nothing in it yet |
| `LoadError` | `load-error.tsx` | A failed load: page-size card or inline notice, with Retry |

## Controls

| Component | File | Use |
| --- | --- | --- |
| `Button` | `button.tsx` | The one button: primary, secondary, ghost, destructive |
| `Field`, `Input`, `Textarea`, `Label` | `field.tsx` | Form fields with their label and error |
| `Select` | `select.tsx` | Single or multiple choice, with search past seven options |
| `Checkbox`, `Switch` | `checkbox.tsx`, `switch.tsx` | On and off |
| `Menu` and parts | `menu.tsx` | A dropdown of actions |
| `Popover` and parts | `popover.tsx` | A floating panel anchored to a trigger |
| `Tooltip` | `tooltip.tsx` | Secondary facts on hover or focus |
| `Dialog`, `ConfirmDialog` | `dialog.tsx` | A modal; the one confirm shape |
| `FilterBar` and parts | `filter-bar.tsx` | Search, one Filter button, removable chips |

Shared app components (the access list, the models picker, budget fields)
take `variant="kit"` or `variant="card"` to draw with these parts on `/next`.

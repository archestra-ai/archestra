# Design kit: required rules

A change here changes every `/next` page, so check the pages that use the
component in the running app, not only its tests.

Every component is listed in `README.md`; add new ones there. The section
"Still drawn with the old UI" is the backlog of shared components to move
onto the kit.

- Every element a kit component renders carries `data-kit` next to
  `data-slot`; the dev "Not kit" marker flags elements without it.
- On a `/next` page it also flags what the page styles itself: a font, text
  size, border or background on any element, and a height, padding or text
  colour passed to a kit component. Pages lay out; a missing look belongs in
  the kit as a prop.
- The kit holds components chosen on purpose: logic stays in shared code,
  don't copy feature files in.
- Tables drop columns by the card's width (`@container`); the 768px page
  column is 766px inside, so a column set to show at `@3xl` never shows there.

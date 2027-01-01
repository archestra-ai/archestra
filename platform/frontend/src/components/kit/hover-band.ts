/**
 * Stretches a block's hover area across the page: two empty strips, one on
 * each side, as tall as the block. Pointing at the margin beside it counts as
 * pointing at it, so its controls show. Nothing lies over the block itself, so
 * clicks are untouched. The shell clips the strips at the page's edges.
 *
 * Only for a block alone in its row: a strip would cover a neighbour.
 */
export const HOVER_BAND_CLASS =
  "relative before:absolute before:inset-y-0 before:right-full before:w-screen after:absolute after:inset-y-0 after:left-full after:w-screen";

/** The same, for a `Section` only while it stands in a `SectionStack`. */
export const STACKED_HOVER_BAND_CLASS =
  "relative in-data-[slot=section-stack]:before:absolute in-data-[slot=section-stack]:before:inset-y-0 in-data-[slot=section-stack]:before:right-full in-data-[slot=section-stack]:before:w-screen in-data-[slot=section-stack]:after:absolute in-data-[slot=section-stack]:after:inset-y-0 in-data-[slot=section-stack]:after:left-full in-data-[slot=section-stack]:after:w-screen";

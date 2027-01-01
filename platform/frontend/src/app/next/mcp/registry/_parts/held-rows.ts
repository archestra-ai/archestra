/** A row somebody added from a list, and where in the whole list it stood. */
export type HeldRow<Row> = { index: number; row: Row };

/**
 * A page of a list that rows leave once they are added, with the added ones
 * kept where they stood, so nothing moves under the reader's pointer.
 * `gone` are the held rows the server no longer lists.
 */
export function withHeldRows<Row extends { id: string }>(params: {
  /** The server's rows from {@link heldOffset} on. */
  rows: Row[];
  gone: HeldRow<Row>[];
  offset: number;
  limit: number;
}): Row[] {
  const { rows, gone, offset, limit } = params;
  const goneIds = new Set(gone.map(({ row }) => row.id));
  const shown = rows.filter((row) => !goneIds.has(row.id));
  for (const { index, row } of [...gone].sort((a, b) => a.index - b.index)) {
    if (index >= offset && index < offset + limit)
      shown.splice(index - offset, 0, row);
  }
  return shown.slice(0, limit);
}

/** Where the server's page starts once the held rows before it have left. */
export function heldOffset(gone: HeldRow<unknown>[], offset: number): number {
  return offset - gone.filter(({ index }) => index < offset).length;
}

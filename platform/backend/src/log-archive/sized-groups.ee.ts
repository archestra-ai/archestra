// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

/** Uploads in flight at once. */
const CONCURRENCY = 8;
/**
 * Content bytes, as stored, of the rows in flight at once. A row is parsed,
 * rebuilt, encrypted and encoded in memory, several copies of its size, so
 * eight large requests (tens of MB each, a long conversation's full history)
 * ran the worker out of memory. A row bigger than this goes alone.
 */
const GROUP_BYTES = 32 * 1024 * 1024;

/**
 * Split rows, in order, into the groups archived at once: up to CONCURRENCY
 * rows and GROUP_BYTES of content each, a bigger row on its own.
 */
export function sizedGroups<T extends { bytes: number }>(
  rows: T[],
  limits = { rows: CONCURRENCY, bytes: GROUP_BYTES },
): T[][] {
  const groups: T[][] = [];
  let group: T[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (
      group.length > 0 &&
      (group.length >= limits.rows || bytes + row.bytes > limits.bytes)
    ) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(row);
    bytes += row.bytes;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

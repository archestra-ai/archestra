/** The list's name in the remembered list orders (`RecordStepper`). */
export const POOL_LIST = "model-pools";

export const POOLS_HREF = "/next/llm/model-pools";

/** A pool's page, or "new" for the New page. */
export function poolHref(id: string) {
  return `${POOLS_HREF}/${id}`;
}

export const ENVIRONMENT_EDIT_PARAM = "edit";
export const ENVIRONMENT_CREATE_PARAM = "create";
/** Opens the org-wide "where new resources land" settings dialog. */
export const ENVIRONMENT_DEFAULTS_PARAM = "resource-defaults";
// Sentinel `edit` value for the org-level default environment, which is a
// virtual row (id `"default"`) rather than a real uuid environment.
export const ENVIRONMENT_DEFAULT_VALUE = "default";
/** With `edit`, opens the editor on this section, e.g. `egress`. */
export const ENVIRONMENT_SECTION_PARAM = "section";

/**
 * Settings link that opens an environment's editor on its Network Egress
 * Policy. Pass {@link ENVIRONMENT_DEFAULT_VALUE} for the default environment.
 */
export function environmentEgressHref(id: string): string {
  const params = new URLSearchParams({
    [ENVIRONMENT_EDIT_PARAM]: id,
    [ENVIRONMENT_SECTION_PARAM]: "egress",
  });
  return `/settings/environments?${params.toString()}`;
}

/**
 * Search string (without leading `?`) with `?edit=<id>` set, preserving other
 * params, so an open environment editor is shareable via the address bar. The
 * `create` param is removed since the two dialogs are mutually exclusive.
 */
export function setEnvironmentEditParam(
  currentSearch: string,
  id: string,
): string {
  const params = new URLSearchParams(currentSearch);
  params.delete(ENVIRONMENT_CREATE_PARAM);
  params.delete(ENVIRONMENT_DEFAULTS_PARAM);
  params.delete(ENVIRONMENT_SECTION_PARAM);
  params.set(ENVIRONMENT_EDIT_PARAM, id);
  return params.toString();
}

/**
 * Search string with `?create` set, preserving other params and removing
 * `edit` (the dialogs are mutually exclusive).
 */
export function setEnvironmentCreateParam(currentSearch: string): string {
  const params = new URLSearchParams(currentSearch);
  params.delete(ENVIRONMENT_EDIT_PARAM);
  params.delete(ENVIRONMENT_DEFAULTS_PARAM);
  params.delete(ENVIRONMENT_SECTION_PARAM);
  params.set(ENVIRONMENT_CREATE_PARAM, "1");
  return params.toString();
}

/**
 * Search string with `?resource-defaults` set, preserving other params and
 * removing the editor params (the dialogs are mutually exclusive).
 */
export function setEnvironmentDefaultsParam(currentSearch: string): string {
  const params = new URLSearchParams(currentSearch);
  params.delete(ENVIRONMENT_EDIT_PARAM);
  params.delete(ENVIRONMENT_CREATE_PARAM);
  params.delete(ENVIRONMENT_SECTION_PARAM);
  params.set(ENVIRONMENT_DEFAULTS_PARAM, "1");
  return params.toString();
}

/**
 * Search string with every dialog param removed, preserving other params. Used
 * when a dialog closes or an unknown `edit` id is ignored.
 */
export function clearEnvironmentDialogParams(currentSearch: string): string {
  const params = new URLSearchParams(currentSearch);
  params.delete(ENVIRONMENT_EDIT_PARAM);
  params.delete(ENVIRONMENT_CREATE_PARAM);
  params.delete(ENVIRONMENT_DEFAULTS_PARAM);
  params.delete(ENVIRONMENT_SECTION_PARAM);
  return params.toString();
}

// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { registerSsoTemplateHelpers } from "@archestra/shared";

type HandlebarsRuntime = typeof import("handlebars");

let runtime: Promise<HandlebarsRuntime> | undefined;

/**
 * The Handlebars build that runs role-mapping and group templates in the
 * browser, with the same helpers the server registers. Loaded on first use:
 * only the identity provider dialog needs it.
 */
export function loadSsoTemplateEngine(): Promise<HandlebarsRuntime> {
  runtime ??= import("handlebars/dist/handlebars").then((module) => {
    const engine = (module.default ?? module) as HandlebarsRuntime;
    registerSsoTemplateHelpers({
      registerHelper: (name, helper) => engine.registerHelper(name, helper),
    });
    return engine;
  });
  return runtime;
}

/**
 * Whether Handlebars cannot parse the template at all. A template like that
 * never matches at sign-in (the server treats the failure as "no match"), so
 * saving it leaves a rule that silently does nothing.
 *
 * Syntax only: a helper that does not exist, or data the template expects and
 * a person's sign-in lacks, shows up when the template runs, in the preview.
 */
export async function hasTemplateSyntaxError(
  template: string,
): Promise<boolean> {
  const engine = await loadSsoTemplateEngine();
  try {
    engine.parse(template);
    return false;
  } catch {
    return true;
  }
}

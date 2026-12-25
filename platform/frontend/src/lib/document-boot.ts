import {
  DOCUMENT_BOOT_GLOBAL,
  type DocumentBoot,
} from "@archestra/shared/document-boot";

/**
 * What the backend wrote into this document (see `DocumentBoot`). A document
 * that carries none, such as one the dev server made while the backend was
 * unreachable, boots as a signed-out visitor's would: the app then resolves
 * everything through the API.
 */
export function readDocumentBoot(): DocumentBoot {
  const boot = (window as unknown as Record<string, unknown>)[
    DOCUMENT_BOOT_GLOBAL
  ] as DocumentBoot | undefined;
  return boot ?? UNSEEDED_BOOT;
}

// === Internal helpers

const UNSEEDED_BOOT: DocumentBoot = {
  env: { enterpriseLicenseActivated: false, fullWhiteLabeling: false },
  hasSessionCookie: false,
  shell: null,
};

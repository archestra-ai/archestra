import {
  hasPngSignature,
  MAX_FAVICON_SIZE_BYTES,
  MAX_LOGO_PIXELS,
  MAX_LOGO_SIZE_BYTES,
} from "@archestra/shared";
import { formatBytes } from "@/lib/utils/format-bytes";

/** Read the uploaded image before putting its data URI into the appearance draft. */
export async function readLogoFile(
  file: File,
  /** The favicon is PNG only and capped at 100 KB; the other assets also take SVG up to 2 MB. */
  { allowSvg }: { allowSvg: boolean },
): Promise<{ dataUri: string } | { problem: string }> {
  const { type } = file;
  if (type !== "image/png" && !(allowSvg && type === "image/svg+xml")) {
    return {
      problem: allowSvg ? "Upload a PNG or SVG file." : "Upload a PNG file.",
    };
  }
  if (!allowSvg && file.size > MAX_FAVICON_SIZE_BYTES) {
    return {
      problem: `${formatBytes(file.size)} is too large. Max ${MAX_FAVICON_SIZE_BYTES / 1024} KB.`,
    };
  }
  if (file.size > MAX_LOGO_SIZE_BYTES) {
    return {
      problem: `${formatBytes(file.size)} is too large. Max 2 MB.`,
    };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const dataUri = `data:${type};base64,${toBase64(bytes)}`;
  if (type === "image/png") {
    const problem = "This file is not a valid PNG image.";
    if (!hasPngSignature(bytes)) return { problem };
    const image = new Image();
    image.src = dataUri;
    try {
      await image.decode();
      if (image.naturalWidth * image.naturalHeight > MAX_LOGO_PIXELS) {
        return { problem: "Choose a PNG image with at most 16 megapixels." };
      }
    } catch {
      return { problem };
    }
  } else if (!isSvgDocument(bytes)) {
    return { problem: "This file is not a valid SVG image." };
  }
  return { dataUri };
}

function isSvgDocument(bytes: Uint8Array): boolean {
  const parsed = new DOMParser().parseFromString(
    new TextDecoder().decode(bytes),
    "image/svg+xml",
  );
  return (
    parsed.documentElement.localName === "svg" &&
    parsed.getElementsByTagName("parsererror").length === 0
  );
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  // In chunks: one call with every byte as an argument overflows the stack.
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

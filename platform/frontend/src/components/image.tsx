import type { CSSProperties, ImgHTMLAttributes, Ref } from "react";

export interface ImageProps extends Omit<
  ImgHTMLAttributes<HTMLImageElement>,
  "src" | "alt"
> {
  src: string;
  /** Required: pass an empty string for a decorative image. */
  alt: string;
  /** Fill the nearest positioned ancestor instead of using width/height. */
  fill?: boolean;
  /** Load eagerly; for images visible on first paint. */
  priority?: boolean;
  ref?: Ref<HTMLImageElement>;
}

/**
 * The app's image element: a plain `<img>` that loads lazily unless
 * `priority` is set. Sources are local files, `/api` icons and data URLs,
 * served as they are.
 */
export default function Image({
  src,
  alt,
  fill,
  priority,
  style,
  ...props
}: ImageProps) {
  return (
    <img
      loading={priority ? "eager" : "lazy"}
      decoding="async"
      {...props}
      src={src}
      alt={alt}
      style={fill ? { ...FILL_STYLE, ...style } : style}
    />
  );
}

// === Internal helpers

const FILL_STYLE: CSSProperties = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
};

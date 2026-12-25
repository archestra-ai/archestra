import { type ComponentType, lazy, type ReactNode, Suspense } from "react";

export interface DynamicOptions {
  /** Rendered while the component's code loads. Nothing by default. */
  loading?: () => ReactNode;
}

/**
 * A component whose code loads when it first renders, in its own chunk. The
 * loader resolves to a module with a default export, or to the component.
 */
export default function dynamic<Props extends object>(
  loader: () => Promise<
    { default: ComponentType<Props> } | ComponentType<Props>
  >,
  options: DynamicOptions = {},
): ComponentType<Props> {
  const Lazy = lazy(async () => {
    const loaded = await loader();
    return typeof loaded === "function" || !("default" in loaded)
      ? { default: loaded as ComponentType<Props> }
      : loaded;
  });
  const fallback = options.loading;
  return function DynamicComponent(props: Props) {
    return (
      <Suspense fallback={fallback ? fallback() : null}>
        <Lazy {...props} />
      </Suspense>
    );
  };
}

import {
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useState,
} from "react";

export interface DynamicOptions {
  /** Rendered while the component's code loads. Nothing by default. */
  loading?: () => ReactNode;
}

export type DynamicComponentType<Props extends object> =
  ComponentType<Props> & {
    preload?: () => Promise<void>;
  };

/**
 * A component whose code loads when it first renders, in its own chunk. The
 * loader resolves to a module with a default export, or to the component.
 */
export default function dynamic<Props extends object>(
  loader: () => Promise<
    { default: ComponentType<Props> } | ComponentType<Props>
  >,
  options: DynamicOptions = {},
): DynamicComponentType<Props> {
  let Resolved: ComponentType<Props> | null = null;
  let pending: Promise<{ default: ComponentType<Props> }> | null = null;

  function load() {
    pending ??= loader()
      .then((loaded) => {
        const Component =
          typeof loaded === "function" || !("default" in loaded)
            ? (loaded as ComponentType<Props>)
            : loaded.default;
        Resolved = Component;
        return { default: Component };
      })
      .catch((error) => {
        pending = null;
        throw error;
      });
    return pending;
  }

  const Lazy = lazy(load);
  const fallback = options.loading;
  const DynamicComponent: DynamicComponentType<Props> = function DynamicWrapper(
    props: Props,
  ) {
    // Latch the render topology per mounted wrapper instance: switching from
    // `<Suspense><Lazy /></Suspense>` to `<Resolved />` on a later rerender
    // after `load()` resolves would unmount and remount stateful children.
    const [useDirect] = useState(() => Resolved !== null);
    if (useDirect && Resolved) {
      return <Resolved {...props} />;
    }
    return (
      <Suspense fallback={fallback ? fallback() : null}>
        <Lazy {...props} />
      </Suspense>
    );
  };
  DynamicComponent.preload = () => load().then(() => {});
  return DynamicComponent;
}

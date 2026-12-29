"use client";

import { createContext, type ReactNode, useContext } from "react";

/**
 * Which look the Messaging Channels parts draw: the app's older one on the
 * old pages, the kit's on `/next`. The `/next` provider pages wrap the same
 * provider bodies in `kit`, so the setup steps, sections and panels follow
 * the kit without a second copy of each provider.
 */
type ChannelVariant = "default" | "kit";

const ChannelVariantContext = createContext<ChannelVariant>("default");

export function ChannelVariantProvider({
  variant,
  children,
}: {
  variant: ChannelVariant;
  children: ReactNode;
}) {
  return (
    <ChannelVariantContext.Provider value={variant}>
      {children}
    </ChannelVariantContext.Provider>
  );
}

export function useChannelVariant(): ChannelVariant {
  return useContext(ChannelVariantContext);
}

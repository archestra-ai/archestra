// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { createContext, type ReactNode, useContext } from "react";

/**
 * Set by a page that puts each part of the provider form in a section of its
 * own (`/next`), to the title of the section around it. A header that repeats
 * that title is left out; any other is a plain subheading, without its
 * description.
 */
export const IdentityProviderSectionTitleContext = createContext<string | null>(
  null,
);

export function IdentityProviderSectionHeader({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const sectionTitle = useContext(IdentityProviderSectionTitleContext);
  if (sectionTitle !== null) {
    if (sectionTitle.toLowerCase() === title.toLowerCase()) return null;
    return <h3 className="text-sm font-medium text-strong">{title}</h3>;
  }
  return (
    <div className="space-y-1">
      <h3 className="text-base font-semibold">{title}</h3>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {children}
      </p>
    </div>
  );
}

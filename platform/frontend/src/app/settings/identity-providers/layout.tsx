import { IdentityProviderPagesRow } from "./_parts/identity-provider-pages";

export default function IdentityProvidersLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-6">
      <IdentityProviderPagesRow />
      {children}
    </div>
  );
}

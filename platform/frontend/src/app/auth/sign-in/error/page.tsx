import { ClientRedirect } from "@/components/client-redirect";
import { useSearchParams } from "@/lib/navigation";

/**
 * Better Auth's SSO plugin sends an internal SSO error (a JWKS endpoint not
 * found, a token that failed verification) to
 * `{errorCallbackURL}/error?error=...&error_description=...`. This page
 * forwards those two parameters to the sign-in page, which shows the message.
 */
export default function SsoErrorPage() {
  const searchParams = useSearchParams();
  const forwarded = new URLSearchParams();
  for (const key of ["error", "error_description"]) {
    const value = searchParams.get(key);
    if (value) forwarded.set(key, value);
  }
  const query = forwarded.toString();
  return (
    <ClientRedirect to={query ? `/auth/sign-in?${query}` : "/auth/sign-in"} />
  );
}

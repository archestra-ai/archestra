/**
 * Mock for `@/lib/navigation`, activated per test file by a bare
 * `vi.mock("@/lib/navigation");`. All hooks are bare `vi.fn()`s — configure
 * via `vi.mocked(useRouter).mockReturnValue(...)`.
 */
import { vi } from "vitest";

export const useRouter = vi.fn();
export const usePathname = vi.fn();
export const useSearchParams = vi.fn();
export const useParams = vi.fn();
export const notFound = vi.fn();
export const useScrollToTopOnNavigation = vi.fn();
export const configureNavigation = vi.fn();
export const isNavigationPending = vi.fn(() => false);
export const keepsScrollPosition = vi.fn(() => false);
export const scrollStateOf = vi.fn(() => undefined);

export class NotFoundError extends Error {}

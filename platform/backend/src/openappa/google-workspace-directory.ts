// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { createHash } from "node:crypto";
import { JWT } from "google-auth-library";
import { z } from "zod";
import { LRUCacheManager } from "@/in-memory-lru-cache";
import { resolveCredentialValue } from "@/services/credentials";
import type { BatteryInstall } from "@/types/openappa-batteries";
import { mapWithConcurrency } from "@/utils/concurrency";
import { WORKSPACE_BATTERY, WORKSPACE_DIRECTORY } from "./battery-target";

/** The delegated account can read Directory only. Drive always uses the member's grant. */
export async function verifyDriveAccount(params: {
  install: BatteryInstall;
  email: string;
  accessToken: string;
}) {
  const { install, email, accessToken } = params;
  const { customerId, token } = await directory(install);
  const [user, about] = await Promise.all([
    lookupUser(token, email),
    getGoogleJson(
      "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,permissionId)",
      accessToken,
    ).then((body) => About.parse(body)),
  ]);
  if (
    !user ||
    user.customerId !== customerId ||
    user.suspended ||
    user.archived ||
    user.primaryEmail !== email ||
    about.user.emailAddress !== email
  )
    return null;
  return {
    customerId,
    directoryUserId: user.id,
    permissionId: about.user.permissionId,
  };
}

/**
 * Who belongs to the Workspace. An address the Directory does not know does
 * not. Guardrails waits only seconds for a check, so one check asks about each
 * address once.
 */
export async function workspaceDirectory(install: BatteryInstall) {
  const { customerId, token } = await directory(install);
  const userOf = once(async (email) => {
    const user = await lookupUser(token, email).catch(outsider);
    return user?.customerId === customerId ? user : null;
  });
  /** The primary address of an active user, whichever of their addresses is given. */
  const activeUser = async (email: string) => {
    const user = await userOf(email.toLowerCase());
    return user && !user.suspended && !user.archived ? user.primaryEmail : null;
  };
  let roster: Promise<string[]> | undefined;
  const everyone = () => (roster ??= activeUsers(token, customerId));
  // The list of a large Workspace can take longer than a check may. So it is
  // read beside the lookups of a big group, and saves those not yet made.
  const listed = new Set<string>();
  let expanding = 0;
  const readList = once(async () => {
    for await (const users of activeUserPages(token, customerId)) {
      for (const user of users) listed.add(user);
      if (!expanding) return;
    }
  });
  return {
    activeUser,
    everyone,
    /** True for an account of the Workspace, also after its user left. */
    isAccount: async (email: string) => !!(await userOf(email.toLowerCase())),
    /** Null for a group with outside members, or one the Directory will not list. */
    activeMembers: once(async (group): Promise<string[] | null> => {
      const addresses = await groupAddresses(token, group).catch(outsider);
      if (!addresses) return null;
      expanding++;
      // The lookups answer for each member, so a failed list costs nothing.
      if (addresses.size > BIG_GROUP) readList("").catch(() => {});
      let outside = false;
      const users = await allOf([...addresses], async (address) => {
        if (outside || listed.has(address)) return address;
        const active = await activeUser(address);
        outside ||= !active;
        return active;
      }).finally(() => expanding--);
      const members = users.filter((user) => user !== null);
      return members.length === users.length ? [...new Set(members)] : null;
    }),
  };
}

/** One answer for each key, also while it is in flight. */
export function once<Value>(look: (key: string) => Promise<Value>) {
  const known = new Map<string, Promise<Value>>();
  return (key: string) => {
    const value = known.get(key) ?? look(key);
    known.set(key, value);
    return value;
  };
}

/**
 * Serve the same selectors and qualified member lookup as the bundled helper,
 * and the readers of one file, which only the member's own grant can list.
 */
export async function workspaceAudience(
  install: BatteryInstall,
  request: unknown,
  fileReaders: (fileId: string) => Promise<string[]>,
) {
  const { artifact } = AudienceRequest.parse(request);
  if ("selector" in artifact && artifact.selector.startsWith(FILE_PREFIX))
    return {
      members: await fileReaders(artifact.selector.slice(FILE_PREFIX.length)),
    };
  const { customerId, token } = await directory(install);
  if ("member" in artifact) {
    const email = z.email().parse(artifact.member.slice(MEMBER_PREFIX.length));
    const user = await lookupUser(token, email);
    if (user && user.customerId !== customerId)
      throw new Error("Different Workspace customer");
    return { principal: user?.primaryEmail ?? null };
  }
  if (artifact.selector === "full-members")
    return { members: await activeUsers(token, customerId) };
  const members = new Set<string>();
  const group = z.email().parse(artifact.selector.slice("group/".length));
  // Set iteration visits newly added groups once, even for a cycle.
  const groups = new Set([group]);
  for (const address of groups) {
    const path = `groups/${encodeURIComponent(address)}/members`;
    for await (const page of pages(token, path, { maxResults: "200" })) {
      for (const member of Members.parse(page).members ?? []) {
        if (member.type === "GROUP") groups.add(member.email);
        else if (member.status !== "SUSPENDED") members.add(member.email);
      }
    }
  }
  return { members: [...members] };
}

// === Google API boundaries ===

const ROOT = "https://admin.googleapis.com/admin/directory/v1";
const TIMEOUT_MS = 4000;
/** Requests in flight for the members of one group. */
const LOOKUPS = 20;
/** In a small Workspace, one page of its list saves most lookups of such a group. */
const BIG_GROUP = 100;
const MEMBER_PREFIX = `${WORKSPACE_BATTERY}:`;
const FILE_PREFIX = "file/";
const AudienceRequest = z.object({
  version: z.literal(1),
  name: z.literal(WORKSPACE_BATTERY),
  kind: z.literal("audience"),
  declaration: z.object({
    templates: z.tuple([
      z.literal("full-members"),
      z.literal("group/<group-address>"),
      z.literal(`${FILE_PREFIX}<file-id>`),
    ]),
  }),
  artifact: z.union([
    z.strictObject({ member: z.string().startsWith(MEMBER_PREFIX) }),
    z.strictObject({
      selector: z.union([
        z.literal("full-members"),
        z.string().startsWith("group/"),
        z.string().startsWith(FILE_PREFIX),
      ]),
    }),
  ]),
});
const ServiceAccount = z.object({
  type: z.literal("service_account"),
  client_email: z.email(),
  private_key: z.string().min(1),
  subject: z.email(),
  customer_id: z.string().regex(/^C[a-zA-Z0-9]+$/),
});
const About = z.object({
  user: z.object({ emailAddress: z.email(), permissionId: z.string().min(1) }),
});
const USER_FIELDS = "id,primaryEmail,customerId,suspended,archived";
const User = z.object({
  id: z.string().min(1),
  primaryEmail: z.email(),
  customerId: z.string().min(1),
  suspended: z.boolean(),
  archived: z.boolean().optional(),
});
// Google omits an empty array. An unrelated or malformed response cannot mean nobody.
const Users = z.object({
  kind: z.literal("admin#directory#users"),
  users: z.array(User).optional(),
});
const Members = z.object({
  kind: z.literal("admin#directory#members"),
  members: z
    .array(
      z.object({
        type: z.enum(["GROUP", "USER", "EXTERNAL"]),
        email: z.email(),
        status: z.string().optional(),
      }),
    )
    .optional(),
});
// A member can also stand for the whole customer, which has no address.
const AnyMembers = Members.extend({
  members: z
    .array(
      z.object({
        type: z.string(),
        email: z.string().optional(),
        status: z.string().optional(),
      }),
    )
    .optional(),
});
const Pagination = z.object({ nextPageToken: z.string().min(1).optional() });

// Reuse Google's short-lived token, never a roster, user or Drive grant. A
// rotated organization secret must not reuse the old delegated token.
const clients = new LRUCacheManager<JWT>({ maxSize: 64 });

async function directory(install: BatteryInstall) {
  const credentialId = install.credentialBindings[WORKSPACE_DIRECTORY];
  const value =
    credentialId &&
    (await resolveCredentialValue({
      organizationId: install.organizationId,
      credentialId,
      scope: "organization",
    }));
  if (!value) throw new Error("Workspace Directory is not connected");
  const account = ServiceAccount.parse(JSON.parse(value));
  const key = `${install.id}:${createHash("sha256").update(value).digest("hex")}`;
  let client = clients.get(key);
  if (!client) {
    client = new JWT({
      email: account.client_email,
      key: account.private_key,
      subject: account.subject,
      scopes: [
        "https://www.googleapis.com/auth/admin.directory.user.readonly",
        "https://www.googleapis.com/auth/admin.directory.group.member.readonly",
      ],
      transporterOptions: {
        timeout: TIMEOUT_MS,
        retry: false,
        redirect: "error",
      },
    });
    clients.set(key, client);
  }
  const { token } = await client.getAccessToken();
  if (!token) throw new Error("Workspace Directory did not issue a token");
  return { customerId: account.customer_id, token };
}

async function* activeUserPages(token: string, customerId: string) {
  const query = {
    customer: customerId,
    maxResults: "500",
    fields: `kind,nextPageToken,users(${USER_FIELDS})`,
  };
  for await (const page of pages(token, "users", query)) {
    const users = Users.parse(page).users ?? [];
    if (users.some((user) => user.customerId !== customerId))
      throw new Error("Different Workspace customer");
    yield users
      .filter((user) => !user.suspended && !user.archived)
      .map((user) => user.primaryEmail);
  }
}

async function activeUsers(token: string, customerId: string) {
  const members = new Set<string>();
  for await (const users of activeUserPages(token, customerId))
    for (const user of users) members.add(user);
  // No readers would pass every check on who may see a company file.
  if (!members.size) throw new Error("The Directory lists no active user");
  return [...members];
}

/** The users in a group and the groups inside it, or null where a member is neither. */
async function groupAddresses(token: string, group: string) {
  const users = new Set<string>();
  // A group is listed once, even for a cycle.
  const groups = new Set([group]);
  let next = [group];
  while (next.length) {
    const lists = await allOf(next, async (address) => {
      const members = [];
      const path = `groups/${encodeURIComponent(address)}/members`;
      for await (const page of pages(token, path, { maxResults: "200" }))
        members.push(...(AnyMembers.parse(page).members ?? []));
      return members;
    });
    next = [];
    for (const { type, email, status } of lists.flat()) {
      if (!email || (type !== "GROUP" && type !== "USER")) return null;
      if (type === "USER") {
        if (status !== "SUSPENDED") users.add(email);
      } else if (!groups.has(email)) {
        groups.add(email);
        next.push(email);
      }
    }
  }
  return users;
}

/** Looks all of them up, a few at a time. One failure fails them all. */
async function allOf<Value>(
  keys: string[],
  look: (key: string) => Promise<Value>,
) {
  const results = await mapWithConcurrency(keys, LOOKUPS, look);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

async function lookupUser(token: string, email: string) {
  const url = `${ROOT}/users/${encodeURIComponent(email)}?fields=${USER_FIELDS}`;
  const body = await getGoogleJson(url, token, { missingUser: true });
  return body === undefined ? null : User.parse(body);
}

async function* pages(
  token: string,
  path: string,
  query: Record<string, string>,
) {
  const url = new URL(`${ROOT}/${path}`);
  url.search = new URLSearchParams(query).toString();
  const seen = new Set<string>();
  for (;;) {
    const page = await getGoogleJson(url.href, token);
    const { nextPageToken } = Pagination.parse(page);
    yield page;
    if (!nextPageToken) return;
    if (seen.has(nextPageToken)) throw new Error("Directory repeated a page");
    seen.add(nextPageToken);
    url.searchParams.set("pageToken", nextPageToken);
  }
}

class GoogleStatusError extends Error {
  constructor(readonly status: number) {
    super(`Google returned ${status}`);
  }
}

/** True where Google says that the caller cannot see what it asked for. */
export function isClosed(error: unknown) {
  return (
    error instanceof GoogleStatusError &&
    (error.status === 403 || error.status === 404)
  );
}

/** The Directory answers 403 or 404 for an address outside the Workspace. */
function outsider(error: unknown) {
  if (isClosed(error)) return null;
  throw error;
}

export async function getGoogleJson(
  url: string,
  token: string,
  options?: { missingUser: true },
): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 404 && options?.missingUser) return undefined;
  if (!response.ok) throw new GoogleStatusError(await statusOf(response));
  return response.json();
}

/** Google also answers 403 for a used-up quota, which says nothing about access. */
async function statusOf(response: Response) {
  if (response.status !== 403) return response.status;
  const refusal = Refusal.safeParse(await response.json().catch(() => null));
  const reasons = refusal.data?.error.errors ?? [];
  return reasons.some(({ reason }) => /(quota|limit)Exceeded$/i.test(reason))
    ? 429
    : 403;
}

const Refusal = z.object({
  error: z.object({ errors: z.array(z.object({ reason: z.string() })) }),
});

// Reading the caller's token from the Authorization header. Kept here (not in collect/index.ts) so tests cover it.

export type BearerResult =
  | { kind: "missing" }
  | { kind: "not-a-user-token"; prefix: string } // e.g. the publishable key, sent when supabase-js had no session
  | { kind: "jwt"; token: string };

export function readBearer(header: string | null | undefined): BearerResult {
  const token = (header ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { kind: "missing" };
  // User access tokens are JWTs: three dot-separated parts.
  if (token.split(".").length !== 3) return { kind: "not-a-user-token", prefix: token.slice(0, 15) };
  return { kind: "jwt", token };
}

/** Constant-time comparison for shared secrets. */
export function safeEqual(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

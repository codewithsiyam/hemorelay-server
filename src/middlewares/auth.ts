import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { ObjectId } from "mongodb";
import { fromNodeHeaders } from "better-auth/node";
import { env } from "../config/env.js";
import { collections } from "../database/mongodb.js";
import { getAuth } from "../modules/auth/auth.js";
import { forbidden, unauthorized } from "../shared/errors/AppError.js";
import type { AuthenticatedUser, AuthUserDoc, UserRole } from "../shared/types/domain.js";
import type { BloodGroup } from "../shared/data/bangladesh.js";

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

let jwksClient: ReturnType<typeof createRemoteJWKSet> | null = null;

function getJwks() {
  if (!jwksClient) {
    const jwksUrl = new URL("/api/auth/jwks", env.BETTER_AUTH_URL);
    jwksClient = createRemoteJWKSet(jwksUrl);
  }
  return jwksClient;
}

export async function verifyBearerJwt(token: string): Promise<JWTPayload> {
  const { payload } = await jwtVerify(token, getJwks(), {
    issuer: env.BETTER_AUTH_URL,
    audience: env.CLIENT_ORIGIN,
  });
  return payload;
}

function mapUserDoc(doc: AuthUserDoc): AuthenticatedUser {
  const id = doc.id ?? doc._id?.toString() ?? "";
  const lastDate = doc.lastDonationDate ? new Date(doc.lastDonationDate) : null;
  const cooldownDays = env.DONATION_COOLDOWN_DAYS;
  const nextDate = lastDate
    ? new Date(lastDate.getTime() + cooldownDays * 24 * 60 * 60 * 1000)
    : null;
  return {
    id,
    email: doc.email,
    name: doc.name,
    role: (doc.role ?? "donor") as UserRole,
    status: (doc.status ?? "active") as "active" | "blocked",
    avatar: doc.avatar ?? doc.image ?? null,
    bloodGroup: (doc.bloodGroup ?? "O+") as BloodGroup,
    district: doc.district ?? "Dhaka",
    upazila: doc.upazila ?? "Savar",
    isAvailable: doc.isAvailable ?? true,
    pausedUntil: doc.pausedUntil ?? null,
    lastDonationDate: lastDate ? lastDate.toISOString() : null,
    nextEligibleDate: nextDate ? nextDate.toISOString() : null,
  };
}

export async function findUserByIdOrEmail(id?: string, email?: string): Promise<AuthenticatedUser | null> {
  const users = collections.users();
  const orConditions: Record<string, unknown>[] = [];
  if (id) {
    orConditions.push({ id });
    if (ObjectId.isValid(id)) {
      orConditions.push({ _id: new ObjectId(id) });
    }
  }
  if (email) {
    orConditions.push({ email });
  }
  if (orConditions.length === 0) return null;

  const doc = await users.findOne({ $or: orConditions });
  return doc ? mapUserDoc(doc) : null;
}

export async function resolveRequestUser(req: Request): Promise<AuthenticatedUser | null> {
  // 1. Prefer Bearer JWT verified cryptographically via JWKS
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (!token) throw unauthorized("Missing bearer token");
    try {
      const payload = await verifyBearerJwt(token);
      const sub = typeof payload.sub === "string" ? payload.sub : undefined;
      const email = typeof payload.email === "string" ? payload.email : undefined;
      const liveUser = await findUserByIdOrEmail(sub, email);
      if (!liveUser) throw unauthorized("User account not found");
      return liveUser;
    } catch (err) {
      if (err instanceof Error && err.name === "AppError") throw err;
      throw unauthorized("Invalid or expired JWT token");
    }
  }

  // 2. Fallback to Better Auth session cookie for browser requests
  try {
    const session = await getAuth().api.getSession({
      headers: fromNodeHeaders(req.headers),
    });
    if (session?.user) {
      const liveUser = await findUserByIdOrEmail(session.user.id, session.user.email);
      if (liveUser) return liveUser;
    }
  } catch {
    // Ignore cookie session lookup errors when unauthenticated
  }

  return null;
}

export async function optionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const user = await resolveRequestUser(req);
    if (user) req.user = user;
    next();
  } catch {
    // On optional routes, treat invalid token as anonymous
    next();
  }
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const user = await resolveRequestUser(req);
    if (!user) {
      return next(unauthorized("Authentication required"));
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

export function requireActiveUser(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) {
    return next(unauthorized("Authentication required"));
  }
  if (req.user.status !== "active") {
    return next(forbidden("Your account is blocked. Contact an administrator."));
  }
  next();
}

export function requireRoles(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      return next(unauthorized("Authentication required"));
    }
    if (req.user.status !== "active") {
      return next(forbidden("Your account is blocked. Contact an administrator."));
    }
    if (!roles.includes(req.user.role)) {
      return next(forbidden("Insufficient role permissions"));
    }
    next();
  };
}

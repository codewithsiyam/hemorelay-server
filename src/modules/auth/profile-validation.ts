import { APIError } from "better-auth/api";
import { BLOOD_GROUPS, DISTRICTS, isValidDistrictUpazila } from "../../shared/data/bangladesh.js";

export type AuthProfileFields = {
  bloodGroup?: unknown;
  district?: unknown;
  upazila?: unknown;
  avatar?: unknown;
  image?: unknown;
  isAvailable?: unknown;
};

export type ExistingAuthProfile = {
  district?: unknown;
  upazila?: unknown;
};

function badRequest(message: string): APIError {
  return new APIError("BAD_REQUEST", { message });
}

export function isValidAvatarValue(value: unknown): value is string {
  if (value === "") return true;
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validates Better Auth custom profile fields on both registration and
 * `/api/auth/update-user`. Without this, clients can bypass the stricter
 * `/api/users/me` schema by writing directly through the auth handler.
 */
export function assertValidAuthProfileFields(
  data: AuthProfileFields,
  existing?: ExistingAuthProfile
): void {
  if (data.bloodGroup !== undefined) {
    if (
      typeof data.bloodGroup !== "string" ||
      !(BLOOD_GROUPS as readonly string[]).includes(data.bloodGroup)
    ) {
      throw badRequest("Select a valid blood group");
    }
  }

  if (data.district !== undefined) {
    if (typeof data.district !== "string" || !DISTRICTS.includes(data.district)) {
      throw badRequest("Select a valid Bangladesh district");
    }
  }

  if (data.upazila !== undefined) {
    if (
      typeof data.upazila !== "string" ||
      !DISTRICTS.some((district) => isValidDistrictUpazila(district, data.upazila as string))
    ) {
      throw badRequest("Select a valid Bangladesh upazila");
    }
  }

  if (data.district !== undefined || data.upazila !== undefined) {
    const district =
      typeof data.district === "string" ? data.district : existing?.district;
    const upazila =
      typeof data.upazila === "string" ? data.upazila : existing?.upazila;
    if (
      typeof district !== "string" ||
      typeof upazila !== "string" ||
      !isValidDistrictUpazila(district, upazila)
    ) {
      throw badRequest("Selected upazila does not belong to the selected district");
    }
  }

  if (data.avatar !== undefined && !isValidAvatarValue(data.avatar)) {
    throw badRequest("Avatar URL must use http or https");
  }

  if (data.image !== undefined && data.image !== null && !isValidAvatarValue(data.image)) {
    throw badRequest("Avatar URL must use http or https");
  }

  if (data.isAvailable !== undefined && typeof data.isAvailable !== "boolean") {
    throw badRequest("isAvailable must be a boolean");
  }
}

/**
 * Keeps Better Auth's core `image` column and the custom `avatar` field in
 * sync so profile serialization always returns the latest validated URL.
 */
export function syncAvatarFields<T extends AuthProfileFields>(data: T): T {
  if (data.image === null) {
    return { ...data, image: data.avatar === undefined ? "" : data.avatar };
  }
  if (data.image !== undefined && data.avatar === undefined) {
    return { ...data, avatar: data.image };
  }
  if (data.avatar !== undefined && data.image === undefined) {
    return { ...data, image: data.avatar };
  }
  return data;
}

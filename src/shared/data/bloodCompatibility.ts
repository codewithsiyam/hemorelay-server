import type { BloodGroup } from "./bangladesh.js";

/**
 * Medically standard RBC compatibility:
 * Given a recipient's needed blood group, returns all compatible donor blood groups.
 */
export const COMPATIBLE_DONORS_FOR_RECIPIENT: Record<BloodGroup, readonly BloodGroup[]> = {
  "O-": ["O-"],
  "O+": ["O+", "O-"],
  "A-": ["A-", "O-"],
  "A+": ["A+", "A-", "O+", "O-"],
  "B-": ["B-", "O-"],
  "B+": ["B+", "B-", "O+", "O-"],
  "AB-": ["AB-", "A-", "B-", "O-"],
  "AB+": ["AB+", "AB-", "A+", "A-", "B+", "B-", "O+", "O-"],
};

export function getCompatibleDonorGroups(recipientBloodGroup: BloodGroup): readonly BloodGroup[] {
  return COMPATIBLE_DONORS_FOR_RECIPIENT[recipientBloodGroup] ?? [recipientBloodGroup];
}

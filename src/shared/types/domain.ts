import type { ObjectId } from "mongodb";
import type { BloodGroup } from "../data/bangladesh.js";

export type UserRole = "donor" | "volunteer" | "admin";
export type UserStatus = "active" | "blocked";
export type DonationStatus = "pending" | "inprogress" | "done" | "canceled";
export type FundingProvider = "stripe";
export type FundingStatus = "pending" | "paid" | "failed" | "canceled";

export interface AuthUserDoc {
  _id?: ObjectId;
  id?: string;
  name: string;
  email: string;
  image?: string | null;
  avatar?: string | null;
  role: UserRole;
  status: UserStatus;
  bloodGroup: BloodGroup;
  district: string;
  upazila: string;
  isAvailable?: boolean;
  lastDonationDate?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface DonationRequestDoc {
  _id?: ObjectId;
  requesterId: string;
  requesterName: string;
  requesterEmail: string;
  recipientName: string;
  recipientDistrict: string;
  recipientUpazila: string;
  hospitalName: string;
  addressLine: string;
  bloodGroup: BloodGroup;
  donationDate: string; // YYYY-MM-DD (Bangladesh local date)
  donationTime: string; // HH:mm
  requestMessage: string;
  status: DonationStatus;
  donorId: string | null;
  donorName: string | null;
  donorEmail: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface DonationStatusHistoryDoc {
  _id?: ObjectId;
  requestId: ObjectId;
  actorId: string;
  actorRole: UserRole;
  fromStatus: DonationStatus | null;
  toStatus: DonationStatus;
  reason?: string;
  createdAt: Date;
}

export interface FundingDoc {
  _id?: ObjectId;
  userId: string;
  userName: string;
  userEmail: string;
  amountPoisha: number;
  currency: "BDT";
  provider: FundingProvider;
  transactionId: string;
  providerRef?: string | null;
  status: FundingStatus;
  validationMeta?: Record<string, unknown> | null;
  createdAt: Date;
  paidAt: Date | null;
  updatedAt: Date;
}

export interface AuditLogDoc {
  _id?: ObjectId;
  actorId: string;
  actorRole: UserRole;
  action: string;
  targetType: "user" | "donationRequest" | "funding";
  targetId: string;
  changes: Record<string, unknown>;
  createdAt: Date;
}

export interface ContactMessageDoc {
  _id?: ObjectId;
  name: string;
  email: string;
  phone?: string;
  message: string;
  status: "new" | "reviewed";
  createdAt: Date;
}

export interface NotificationDoc {
  _id?: ObjectId;
  userId: string;
  type: "request_claimed" | "status_updated" | "role_updated" | "account_status";
  title: string;
  message: string;
  readAt: Date | null;
  createdAt: Date;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  status: UserStatus;
  avatar: string | null;
  bloodGroup: BloodGroup;
  district: string;
  upazila: string;
  isAvailable: boolean;
  lastDonationDate: string | null;
  nextEligibleDate: string | null;
}

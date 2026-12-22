import type { ObjectId } from "mongodb";
import type { BloodGroup } from "../data/bangladesh.js";

export type UserRole = "donor" | "volunteer" | "admin";
export type UserStatus = "active" | "blocked";
export type DonationStatus = "pending" | "inprogress" | "done" | "canceled";
export type RequestUrgency = "normal" | "urgent" | "critical";
export type FundingProvider = "stripe";
export type FundingStatus = "pending" | "paid" | "failed" | "canceled";
export type BloodDriveStatus = "upcoming" | "completed" | "canceled";
export type ReportStatus = "open" | "resolved" | "dismissed";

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
  /** Donor-selected pause date (YYYY-MM-DD, Asia/Dhaka). Hidden from search until this date passes. */
  pausedUntil?: string | null;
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
  /** Requester-declared priority; defaults to normal for legacy documents. */
  urgency?: RequestUrgency;
  /** Number of blood bags/units needed (1-10); defaults to 1 for legacy documents. */
  unitsNeeded?: number;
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
  targetType:
    | "user"
    | "donationRequest"
    | "funding"
    | "bloodDrive"
    | "report"
    | "contactMessage";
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
  type:
    | "request_claimed"
    | "status_updated"
    | "role_updated"
    | "account_status"
    | "request_match"
    | "feedback_received"
    | "message_received";
  title: string;
  message: string;
  /** Optional in-app destination for this notification (for example a donation request page). */
  link?: string | null;
  readAt: Date | null;
  createdAt: Date;
}

export interface FeedbackDoc {
  _id?: ObjectId;
  requestId: ObjectId;
  requesterId: string;
  donorId: string;
  rating: number; // 1-5
  message: string;
  createdAt: Date;
}

/** Private coordination message between a request's requester and its assigned donor. */
export interface RequestMessageDoc {
  _id?: ObjectId;
  requestId: ObjectId;
  senderId: string;
  senderName: string;
  senderRole: UserRole;
  body: string;
  createdAt: Date;
}

export interface BloodDriveDoc {
  _id?: ObjectId;
  title: string;
  district: string;
  upazila: string;
  venue: string;
  address: string;
  /** YYYY-MM-DD (Bangladesh local date) */
  date: string;
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  organizer: string;
  description: string;
  capacity: number | null;
  status: BloodDriveStatus;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface BloodDriveRegistrationDoc {
  _id?: ObjectId;
  driveId: ObjectId;
  userId: string;
  name: string;
  bloodGroup: BloodGroup;
  district: string;
  upazila: string;
  createdAt: Date;
}

export interface ReportDoc {
  _id?: ObjectId;
  reporterId: string;
  reporterName: string;
  targetType: "donationRequest" | "user";
  targetId: string;
  reason: string;
  details: string;
  status: ReportStatus;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resolvedAt: Date | null;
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
  pausedUntil: string | null;
  lastDonationDate: string | null;
  nextEligibleDate: string | null;
}

import { MongoClient, type Collection, type Db } from "mongodb";
import { env } from "../config/env.js";
import type {
  AuditLogDoc,
  AuthUserDoc,
  BloodDriveDoc,
  BloodDriveRegistrationDoc,
  ContactMessageDoc,
  DonationRequestDoc,
  DonationStatusHistoryDoc,
  FeedbackDoc,
  FundingDoc,
  NotificationDoc,
  ReportDoc,
  RequestMessageDoc,
} from "../shared/types/domain.js";

let client: MongoClient | null = null;
let db: Db | null = null;
let lastDbError: string | null = null;

export function getMongoClient(): MongoClient {
  if (!client) {
    client = new MongoClient(env.MONGODB_URI, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 5000,
    });
  }
  return client;
}

export async function connectDatabase(): Promise<Db> {
  if (db) {
    try {
      await db.command({ ping: 1 });
      return db;
    } catch {
      client = null;
      db = null;
    }
  }
  try {
    const mongoClient = getMongoClient();
    await mongoClient.connect();
    db = mongoClient.db(env.MONGODB_DB_NAME);
    lastDbError = null;
    await ensureIndexes(db);
    return db;
  } catch (err) {
    lastDbError = err instanceof Error ? err.message : "Database connection failed";
    client = null;
    db = null;
    throw err;
  }
}

export function getDb(): Db {
  if (!db) {
    db = getMongoClient().db(env.MONGODB_DB_NAME);
  }
  return db;
}

export function setTestDb(testDb: Db): void {
  db = testDb;
}

export async function checkDatabaseHealth(): Promise<{ healthy: boolean; error: string | null }> {
  try {
    await getDb().command({ ping: 1 });
    lastDbError = null;
    return { healthy: true, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Ping failed";
    lastDbError = message;
    return { healthy: false, error: message };
  }
}

export async function closeDatabase(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

export const collections = {
  users: (): Collection<AuthUserDoc> => getDb().collection<AuthUserDoc>("user"),
  donationRequests: (): Collection<DonationRequestDoc> =>
    getDb().collection<DonationRequestDoc>("donationRequests"),
  statusHistory: (): Collection<DonationStatusHistoryDoc> =>
    getDb().collection<DonationStatusHistoryDoc>("donationStatusHistory"),
  fundings: (): Collection<FundingDoc> => getDb().collection<FundingDoc>("fundings"),
  auditLogs: (): Collection<AuditLogDoc> => getDb().collection<AuditLogDoc>("auditLogs"),
  contactMessages: (): Collection<ContactMessageDoc> =>
    getDb().collection<ContactMessageDoc>("contactMessages"),
  notifications: (): Collection<NotificationDoc> =>
    getDb().collection<NotificationDoc>("notifications"),
  feedback: (): Collection<FeedbackDoc> => getDb().collection<FeedbackDoc>("feedback"),
  bloodDrives: (): Collection<BloodDriveDoc> => getDb().collection<BloodDriveDoc>("bloodDrives"),
  bloodDriveRegistrations: (): Collection<BloodDriveRegistrationDoc> =>
    getDb().collection<BloodDriveRegistrationDoc>("bloodDriveRegistrations"),
  reports: (): Collection<ReportDoc> => getDb().collection<ReportDoc>("reports"),
  messages: (): Collection<RequestMessageDoc> =>
    getDb().collection<RequestMessageDoc>("requestMessages"),
};

export async function ensureIndexes(database: Db): Promise<void> {
  await Promise.all([
    database.collection("user").createIndex({ role: 1, status: 1, bloodGroup: 1, district: 1, upazila: 1 }),
    database.collection("donationRequests").createIndex({ status: 1, createdAt: -1 }),
    database.collection("donationRequests").createIndex({ requesterId: 1, createdAt: -1 }),
    database.collection("donationRequests").createIndex({ donorId: 1 }),
    database.collection("donationStatusHistory").createIndex({ requestId: 1, createdAt: 1 }),
    database.collection("fundings").createIndex({ transactionId: 1 }, { unique: true }),
    database.collection("fundings").createIndex({ status: 1, paidAt: -1 }),
    database.collection("fundings").createIndex({ userId: 1, createdAt: -1 }),
    database.collection("auditLogs").createIndex({ createdAt: -1 }),
    database.collection("contactMessages").createIndex({ createdAt: -1 }),
    database.collection("notifications").createIndex({ userId: 1, createdAt: -1 }),
    database.collection("feedback").createIndex({ requestId: 1 }, { unique: true }),
    database.collection("feedback").createIndex({ donorId: 1, createdAt: -1 }),
    database.collection("bloodDrives").createIndex({ status: 1, date: 1, startTime: 1 }),
    database
      .collection("bloodDriveRegistrations")
      .createIndex({ driveId: 1, userId: 1 }, { unique: true }),
    database.collection("bloodDriveRegistrations").createIndex({ userId: 1, createdAt: -1 }),
    database.collection("reports").createIndex({ status: 1, createdAt: -1 }),
    database.collection("reports").createIndex({ targetType: 1, targetId: 1 }),
    database.collection("requestMessages").createIndex({ requestId: 1, createdAt: 1 }),
  ]);
}

import { MongoClient, type Collection, type Db } from "mongodb";
import { env } from "../config/env.js";
import type {
  AuditLogDoc,
  AuthUserDoc,
  ContactMessageDoc,
  DonationRequestDoc,
  DonationStatusHistoryDoc,
  FundingDoc,
  NotificationDoc,
} from "../shared/types/domain.js";

let client: MongoClient | null = null;
let db: Db | null = null;

export function getMongoClient(): MongoClient {
  if (!client) {
    client = new MongoClient(env.MONGODB_URI, {
      maxPoolSize: 20,
      serverSelectionTimeoutMS: 5000,
    });
  }
  return client;
}

export async function connectDatabase(): Promise<Db> {
  if (db) return db;
  const mongoClient = getMongoClient();
  await mongoClient.connect();
  db = mongoClient.db(env.MONGODB_DB_NAME);
  await ensureIndexes(db);
  return db;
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

export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    await getDb().command({ ping: 1 });
    return true;
  } catch {
    return false;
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
  ]);
}

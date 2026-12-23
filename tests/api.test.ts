import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { BLOOD_GROUPS, DISTRICTS, isValidDistrictUpazila } from "../src/shared/data/bangladesh.js";
import { getCompatibleDonorGroups } from "../src/shared/data/bloodCompatibility.js";
import { isPaymentProviderConfigured } from "../src/modules/funding/funding.routes.js";
import {
  getCooldownEligibleDate,
  isAllowedTransition,
  isInDonationCooldown,
  isNotPastDate,
  isPausedOnDate,
  isValidDateString,
  isValidTimeString,
  serializeRequest,
  todayDhakaDate,
} from "../src/modules/donations/donations.routes.js";
import { parsePositiveInt } from "../src/shared/utils/http.js";
import type { DonationRequestDoc } from "../src/shared/types/domain.js";
import {
  assertValidAuthProfileFields,
  isValidAvatarValue,
  syncAvatarFields,
} from "../src/modules/auth/profile-validation.js";

const app = createApp();

describe("HEMORELAY API Core Security & Validation", () => {
  it("validates Bangladesh geocode dataset (64 districts)", () => {
    expect(DISTRICTS.length).toBe(64);
    expect(BLOOD_GROUPS).toEqual(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]);
    expect(isValidDistrictUpazila("Dhaka", "Savar")).toBe(true);
    expect(isValidDistrictUpazila("Dhaka", "NonExistentUpazila")).toBe(false);
  });

  it("rejects unauthenticated access to private profile and admin endpoints", async () => {
    const meRes = await request(app).get("/api/users/me");
    expect(meRes.status).toBe(401);

    const adminRes = await request(app).get("/api/admin/users");
    expect(adminRes.status).toBe(401);

    const fundingRes = await request(app).get("/api/funding");
    expect(fundingRes.status).toBe(401);
  });

  it("rejects malformed bearer JWT on protected routes", async () => {
    const res = await request(app)
      .get("/api/users/me")
      .set("Authorization", "Bearer invalid.jwt.token");
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it("returns curated fallback with medical disclaimer on chatbot endpoint", async () => {
    const res = await request(app)
      .post("/api/chatbot/messages")
      .send({ message: "Who is eligible to donate blood?" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.mode).toBe("curated_fallback");
    expect(res.body.data.disclaimer).toContain("healthcare professional");
  });

  it("validates donor search requires at least one filter", async () => {
    const res = await request(app).get("/api/donors/search");
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("returns 404 for unknown API routes", async () => {
    const res = await request(app).get("/api/non-existent-route");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
  });

  it("computes medically accurate blood compatibility groups", () => {
    expect(getCompatibleDonorGroups("O-")).toEqual(["O-"]);
    expect(getCompatibleDonorGroups("AB+").length).toBe(8);
    expect(getCompatibleDonorGroups("A+")).toEqual(["A+", "A-", "O+", "O-"]);
  });

  it("protects notifications and admin audit-logs endpoints", async () => {
    const notifRes = await request(app).get("/api/notifications");
    expect(notifRes.status).toBe(401);

    const auditRes = await request(app).get("/api/admin/audit-logs");
    expect(auditRes.status).toBe(401);
  });

  it("checks Stripe payment provider configuration without crashing when unconfigured", () => {
    expect(typeof isPaymentProviderConfigured()).toBe("boolean");
  });

  it("enforces the donation status state machine", () => {
    expect(isAllowedTransition("pending", "canceled")).toBe(true);
    expect(isAllowedTransition("pending", "inprogress")).toBe(false);
    expect(isAllowedTransition("pending", "done")).toBe(false);
    expect(isAllowedTransition("inprogress", "done")).toBe(true);
    expect(isAllowedTransition("inprogress", "canceled")).toBe(true);
    expect(isAllowedTransition("inprogress", "pending")).toBe(false);
    expect(isAllowedTransition("done", "canceled")).toBe(false);
    expect(isAllowedTransition("canceled", "pending")).toBe(false);
  });

  it("validates real calendar dates, future donation dates and 24-hour times", () => {
    expect(isValidDateString("2026-12-25")).toBe(true);
    expect(isValidDateString("2026-02-30")).toBe(false);
    expect(isValidDateString("2026-99-99")).toBe(false);
    expect(isValidDateString("25-12-2026")).toBe(false);
    expect(isNotPastDate("2999-01-01")).toBe(true);
    expect(isNotPastDate("2000-01-01")).toBe(false);
    expect(isValidTimeString("09:30")).toBe(true);
    expect(isValidTimeString("23:59")).toBe(true);
    expect(isValidTimeString("24:00")).toBe(false);
    expect(isValidTimeString("99:99")).toBe(false);
  });

  it("strips private fields from public donation serialization", () => {
    const doc: DonationRequestDoc = {
      _id: undefined,
      requesterId: "user-1",
      requesterName: "Private Requester",
      requesterEmail: "private@example.com",
      recipientName: "Recipient",
      recipientDistrict: "Dhaka",
      recipientUpazila: "Savar",
      hospitalName: "Private Hospital",
      addressLine: "Private Address",
      bloodGroup: "O+",
      donationDate: "2999-01-01",
      donationTime: "10:00",
      requestMessage: "Private message",
      status: "pending",
      donorId: null,
      donorName: null,
      donorEmail: null,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      deletedAt: null,
    };

    const publicView = serializeRequest(doc, false) as Record<string, unknown>;
    expect(publicView.recipientName).toBe("Recipient");
    expect(publicView).not.toHaveProperty("requesterEmail");
    expect(publicView).not.toHaveProperty("requesterId");
    expect(publicView).not.toHaveProperty("hospitalName");
    expect(publicView).not.toHaveProperty("addressLine");
    expect(publicView).not.toHaveProperty("donorId");

    const privateView = serializeRequest(doc, true) as Record<string, unknown>;
    expect(privateView.requesterEmail).toBe("private@example.com");
    expect(privateView.hospitalName).toBe("Private Hospital");

    const maskedView = serializeRequest(doc, true, { showEmails: false }) as Record<string, unknown>;
    expect(maskedView).not.toHaveProperty("requesterEmail");

    // Legacy documents without urgency get safe defaults in both scopes.
    expect(publicView.urgency).toBe("normal");
    expect(publicView.unitsNeeded).toBe(1);
    expect(privateView.urgency).toBe("normal");
  });

  it("handles urgency/units fields and temporary donor pause date semantics", () => {
    expect(todayDhakaDate(new Date("2026-01-01T20:00:00Z"))).toBe("2026-01-02");
    expect(isPausedOnDate("2026-01-10", "2026-01-10")).toBe(true);
    expect(isPausedOnDate("2026-01-11", "2026-01-10")).toBe(true);
    expect(isPausedOnDate("2026-01-09", "2026-01-10")).toBe(false);
    expect(isPausedOnDate(null, "2026-01-10")).toBe(false);
    expect(isPausedOnDate(undefined, "2026-01-10")).toBe(false);
  });

  it("protects new feedback, reports, blood-drive and analytics endpoints", async () => {
    const feedbackRes = await request(app).get(
      "/api/donation-requests/507f1f77bcf86cd799439011/feedback"
    );
    expect(feedbackRes.status).toBe(401);

    const reportRes = await request(app).post("/api/reports").send({
      targetType: "donationRequest",
      targetId: "507f1f77bcf86cd799439011",
      reason: "Spam",
    });
    expect(reportRes.status).toBe(401);

    const adminReportsRes = await request(app).get("/api/admin/reports");
    expect(adminReportsRes.status).toBe(401);

    const driveCreateRes = await request(app).post("/api/blood-drives").send({});
    expect(driveCreateRes.status).toBe(401);

    const analyticsRes = await request(app).get("/api/dashboard/analytics");
    expect(analyticsRes.status).toBe(401);

    const impactRes = await request(app).get("/api/users/me/impact");
    expect(impactRes.status).toBe(401);

    const deleteUserRes = await request(app).delete(
      "/api/admin/users/507f1f77bcf86cd799439011"
    );
    expect(deleteUserRes.status).toBe(401);
  });

  it("parses pagination integers safely and rejects Infinity/float injection", () => {
    expect(parsePositiveInt("2", 1, 50)).toBe(2);
    expect(parsePositiveInt("1e999", 1, 50)).toBe(1);
    expect(parsePositiveInt("2.5", 1, 50)).toBe(1);
    expect(parsePositiveInt("-3", 1, 50)).toBe(1);
    expect(parsePositiveInt("999", 10, 50)).toBe(50);
  });

  it("returns a clean 400 for malformed JSON bodies instead of a 500", async () => {
    const res = await request(app)
      .post("/api/contact")
      .set("Content-Type", "application/json")
      .send('{"name": "Broken"');
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe("INVALID_JSON");
  });

  it("rejects avatar upload without a file and contact submissions with short messages", async () => {
    const uploadRes = await request(app).post("/api/uploads/avatar");
    expect(uploadRes.status).toBe(400);
    expect(uploadRes.body.success).toBe(false);

    const contactRes = await request(app)
      .post("/api/contact")
      .send({ name: "Test User", email: "test@example.com", message: "short" });
    expect(contactRes.status).toBe(400);
  });

  it("rejects empty chatbot messages and unknown admin contact inbox access", async () => {
    const chatRes = await request(app).post("/api/chatbot/messages").send({ message: "" });
    expect(chatRes.status).toBe(400);

    const inboxRes = await request(app).get("/api/contact/messages");
    expect(inboxRes.status).toBe(401);
  });

  it("protects private request coordination messages behind authentication", async () => {
    const fakeId = "64b7f0c2a1b2c3d4e5f60718";
    const listRes = await request(app).get(`/api/donation-requests/${fakeId}/messages`);
    expect(listRes.status).toBe(401);
    expect(listRes.body.success).toBe(false);

    const sendRes = await request(app)
      .post(`/api/donation-requests/${fakeId}/messages`)
      .send({ body: "Hello" });
    expect(sendRes.status).toBe(401);
    expect(sendRes.body.success).toBe(false);

    const streamRes = await request(app).get(`/api/donation-requests/${fakeId}/messages/stream`);
    expect(streamRes.status).toBe(401);
    expect(streamRes.body.success).toBe(false);
  });

  it("validates Better Auth registration/profile custom fields server-side", () => {
    expect(isValidAvatarValue("")).toBe(true);
    expect(isValidAvatarValue("https://i.ibb.co/abc/avatar.png")).toBe(true);
    expect(isValidAvatarValue("http://example.com/avatar.png")).toBe(true);
    expect(isValidAvatarValue("javascript:alert(1)")).toBe(false);
    expect(isValidAvatarValue("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);

    expect(() =>
      assertValidAuthProfileFields({
        bloodGroup: "O+",
        district: "Dhaka",
        upazila: "Savar",
        avatar: "https://i.ibb.co/abc/avatar.png",
        image: "https://i.ibb.co/abc/avatar.png",
        isAvailable: true,
      })
    ).not.toThrow();

    expect(() => assertValidAuthProfileFields({ bloodGroup: "ZZ+" })).toThrow(
      "Select a valid blood group"
    );
    expect(() => assertValidAuthProfileFields({ district: "Mars" })).toThrow(
      "Select a valid Bangladesh district"
    );
    expect(() => assertValidAuthProfileFields({ upazila: "Nowhere" })).toThrow(
      "Select a valid Bangladesh upazila"
    );
    expect(() =>
      assertValidAuthProfileFields({ district: "Dhaka", upazila: "Teknaf" })
    ).toThrow("Selected upazila does not belong to the selected district");
    expect(() =>
      assertValidAuthProfileFields({ district: "Chattogram" }, { district: "Dhaka", upazila: "Savar" })
    ).toThrow("Selected upazila does not belong to the selected district");
    expect(() =>
      assertValidAuthProfileFields({ avatar: "javascript:alert(1)" })
    ).toThrow("Avatar URL must use http or https");
    expect(() =>
      assertValidAuthProfileFields({ image: "javascript:alert(1)" })
    ).toThrow("Avatar URL must use http or https");
    expect(() => assertValidAuthProfileFields({ isAvailable: "yes" })).toThrow(
      "isAvailable must be a boolean"
    );

    expect(
      syncAvatarFields({ image: "https://i.ibb.co/new/avatar.png" })
    ).toEqual({
      image: "https://i.ibb.co/new/avatar.png",
      avatar: "https://i.ibb.co/new/avatar.png",
    });
    expect(syncAvatarFields({ avatar: "" })).toEqual({ avatar: "", image: "" });
  });

  it("enforces the post-donation cooldown window for donors", () => {
    const now = new Date("2026-06-01T12:00:00.000Z");
    // Donated yesterday: still in cooldown, eligible 120 days later.
    const eligible = getCooldownEligibleDate(new Date("2026-05-31T12:00:00.000Z"), 120);
    expect(eligible?.toISOString()).toBe("2026-09-28T12:00:00.000Z");
    expect(isInDonationCooldown(new Date("2026-05-31T12:00:00.000Z"), now, 120)).toBe(true);
    // Donated 121 days ago: eligible again.
    expect(isInDonationCooldown(new Date("2026-02-01T12:00:00.000Z"), now, 120)).toBe(false);
    // No recorded donation or invalid date: never blocked.
    expect(isInDonationCooldown(null, now, 120)).toBe(false);
    expect(isInDonationCooldown(undefined, now, 120)).toBe(false);
    expect(isInDonationCooldown("not-a-date", now, 120)).toBe(false);
    expect(getCooldownEligibleDate(null, 120)).toBeNull();
  });
});

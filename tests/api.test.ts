import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { BLOOD_GROUPS, DISTRICTS, isValidDistrictUpazila } from "../src/shared/data/bangladesh.js";
import { getCompatibleDonorGroups } from "../src/shared/data/bloodCompatibility.js";
import { isPaymentProviderConfigured } from "../src/modules/funding/funding.routes.js";

const app = createApp();

describe("PulseBridge BD API Core Security & Validation", () => {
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

  it("checks payment provider configuration without crashing when unconfigured", () => {
    expect(typeof isPaymentProviderConfigured("sslcommerz")).toBe("boolean");
    expect(typeof isPaymentProviderConfigured("stripe")).toBe("boolean");
  });
});

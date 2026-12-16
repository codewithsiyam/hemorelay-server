import { closeDatabase, collections, connectDatabase } from "../src/database/mongodb.js";

const email = process.argv[2];
if (!email) {
  console.error("Usage: npm run promote-admin -- <user-email>");
  process.exit(1);
}

async function run() {
  await connectDatabase();
  const result = await collections.users().updateOne(
    { email },
    { $set: { role: "admin", status: "active", updatedAt: new Date() } }
  );
  if (result.matchedCount === 0) {
    console.error(`No user found with email: ${email}`);
    process.exit(1);
  }
  console.log(`Successfully promoted ${email} to admin.`);
  await closeDatabase();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

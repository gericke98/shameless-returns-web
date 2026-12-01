import "dotenv/config";
import { defineConfig } from "drizzle-kit";

// Config only. The SQL in drizzle/ is hand-written and applied by hand
// (see db/schema.ts, "APPLYING SCHEMA CHANGES"): never run generate or push.
export default defineConfig({
  schema: "./db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});

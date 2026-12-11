/**
 * Records, then removes, false organiser sign-ups.
 *
 *   node dist/scripts/remove-signups.js 2026-12-11
 *       lists everyone who signed up since that day and still waits for approval, and saves the list. Removes nothing.
 *
 *   node dist/scripts/remove-signups.js 2026-12-11 --keep real@example.com,other@example.com --delete
 *       removes them, except the addresses after --keep.
 *
 * Approved and deactivated accounts, older sign-ups and anyone with an event are never touched.
 */
import "dotenv/config";
import fs from "fs";
import os from "os";
import path from "path";
import mongoose from "mongoose";
import { removeSignups, waitingSignups } from "../services/signups";

async function main() {
  const args = process.argv.slice(2);
  const since = new Date(args[0] || "");
  if (!/^\d{4}-\d{2}-\d{2}/.test(args[0] || "") || isNaN(since.getTime())) {
    console.log("Say from which day: node dist/scripts/remove-signups.js 2026-12-11");
    process.exit(1);
  }
  const at = args.indexOf("--keep");
  const keep = at >= 0 ? String(args[at + 1] || "").split(",") : [];

  await mongoose.connect(process.env.TICKETS_DB || "mongodb://localhost:27017/tickets");
  console.log(`Database: ${mongoose.connection.name}`);
  const accounts = await waitingSignups(since, keep);
  if (!accounts.length) {
    console.log("No sign-ups waiting since that day.");
    return;
  }
  for (const a of accounts) {
    console.log(`  ${new Date((a as any).createdAt).toISOString().slice(0, 16)}  ${a.email}  ${a.organisation || ""}`);
  }
  const file = path.join(os.homedir(), `signups-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify(accounts, null, 2), { mode: 0o600 });
  console.log(`\n${accounts.length} sign-ups. A record of them is saved in ${file}`);

  if (!args.includes("--delete")) {
    console.log("Nothing was removed. Check the list, then run again with --delete (and --keep for any real ones).");
    return;
  }
  const { removed, unsent } = await removeSignups(accounts);
  console.log(`Removed ${removed} accounts and ${unsent} unsent emails to them.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());

import { Low } from "lowdb";
import { JSONFile } from "lowdb/node";

const adapter = new JSONFile("./db.json");
export const db = new Low(adapter, {
  resources: [],
  events: [],
  resourceRequests: [],
  locks: [],
  approvalLogs: [],
  executionLogs: []
});

export async function readDB() {
  await db.read();
  db.data ||= {
    resources: [],
    events: [],
    resourceRequests: [],
    locks: [],
    approvalLogs: [],
    executionLogs: []
  };
}

export async function writeDB() {
  await db.write();
}

import { db, readDB, writeDB } from "./db.js";

await readDB();

db.data.resources = [
  { id: "venue_aud", type: "venue", name: "Auditorium", qty: 1, capacity: 400 },
  { id: "venue_sem1", type: "venue", name: "Seminar Hall 1", qty: 1, capacity: 200 },
  { id: "venue_sem2", type: "venue", name: "Seminar Hall 2", qty: 1, capacity: 120 },

  { id: "eq_sound", type: "equipment", name: "Sound System", qty: 2 },
  { id: "eq_projector", type: "equipment", name: "Projector", qty: 3 },
  { id: "eq_mics", type: "equipment", name: "Wireless Mics", qty: 8 },

  { id: "vol_pool", type: "volunteer", name: "Volunteer Pool", qty: 30 }
];

db.data.events = [];
db.data.resourceRequests = [];
db.data.locks = [];
db.data.approvalLogs = [];
db.data.executionLogs = [];

await writeDB();

console.log("✅ Seeded db.json with default resources.");

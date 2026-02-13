import express from "express";
import cors from "cors";
import { nanoid } from "nanoid";
import { db, readDB, writeDB } from "./db.js";

const app = express();
app.use(cors());
app.use(express.json());

const PORT = 4000;

// ---- Lifecycle statuses
const STATUS = {
  DRAFT: "Draft",
  DEPT_REVIEW: "Dept Review",
  MOD_REQUIRED: "Modification Required",
  DEPT_REJECTED: "Dept Rejected",

  COMMITTEE_REVIEW: "Committee Review",
  COMMITTEE_APPROVED: "Committee Approved",
  COMMITTEE_REJECTED: "Committee Rejected",
  CONFLICT_DETECTED: "Conflict Detected",

  RESOURCE_VALIDATION: "Resource Validation",
  FULLY_APPROVED: "Fully Approved",
  PARTIALLY_APPROVED: "Partially Approved",
  RESOURCE_CONFLICT: "Resource Conflict",

  ONGOING: "Ongoing",
  COMPLETED: "Completed"
};

const LOCK_TTL_MS = 48 * 60 * 60 * 1000;

// ---- Helpers
function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

function logApproval(eventId, level, action, comments = "") {
  db.data.approvalLogs.push({
    id: nanoid(),
    eventId,
    level,
    action,
    comments,
    ts: Date.now()
  });
}

function cleanupExpiredLocks() {
  const now = Date.now();
  const before = db.data.locks.length;

  db.data.locks = db.data.locks.filter((l) => {
    const expired = now > l.expiresAt;
    if (expired) {
      logApproval(l.eventId, "system", "Auto-release locks", "48h TTL expired");
    }
    return !expired;
  });

  return db.data.locks.length !== before;
}

function lockedQty(resourceId, startMs, endMs) {
  let sum = 0;
  for (const lock of db.data.locks) {
    if (lock.resourceId !== resourceId) continue;
    const e = db.data.events.find((x) => x.id === lock.eventId);
    if (!e) continue;
    if (overlaps(startMs, endMs, e.startMs, e.endMs)) sum += lock.qty;
  }
  return sum;
}

function detectVenueConflict(venueId, startMs, endMs, ignoreEventId = null) {
  const relevant = db.data.events.filter((e) => {
    if (ignoreEventId && e.id === ignoreEventId) return false;
    if (e.venueId !== venueId) return false;
    // consider events that are real submissions (not rejected at dept/committee)
    if ([STATUS.DEPT_REJECTED, STATUS.COMMITTEE_REJECTED].includes(e.status)) return false;
    return true;
  });

  for (const e of relevant) {
    if (overlaps(startMs, endMs, e.startMs, e.endMs)) {
      return { conflict: true, withEventId: e.id, withEventName: e.name };
    }
  }
  return { conflict: false };
}

function lockResourcesForEvent(event) {
  const expiresAt = Date.now() + LOCK_TTL_MS;

  // lock venue
  db.data.locks.push({
    id: nanoid(),
    eventId: event.id,
    resourceId: event.venueId,
    qty: 1,
    expiresAt
  });

  // lock additional resources
  for (const rr of event.requiredResources) {
    db.data.locks.push({
      id: nanoid(),
      eventId: event.id,
      resourceId: rr.resourceId,
      qty: rr.qty,
      expiresAt
    });
  }

  logApproval(event.id, "committee", "Lock tentative resources", "Locked for 48h");
}

function createResourceRequests(event) {
  // Venue request
  db.data.resourceRequests.push({
    id: nanoid(),
    eventId: event.id,
    resourceId: event.venueId,
    qty: 1,
    status: "pending", // approved/rejected
    comments: "",
    reviewedAt: null
  });

  // Other requests
  for (const rr of event.requiredResources) {
    db.data.resourceRequests.push({
      id: nanoid(),
      eventId: event.id,
      resourceId: rr.resourceId,
      qty: rr.qty,
      status: "pending",
      comments: "",
      reviewedAt: null
    });
  }
}

function recomputeEventFinalStatus(eventId) {
  const event = db.data.events.find((e) => e.id === eventId);
  if (!event) return;

  const reqs = db.data.resourceRequests.filter((r) => r.eventId === eventId);
  if (reqs.length === 0) return;

  const pending = reqs.filter((r) => r.status === "pending").length;
  const approved = reqs.filter((r) => r.status === "approved").length;
  const rejected = reqs.filter((r) => r.status === "rejected").length;

  if (pending > 0) {
    event.status = STATUS.RESOURCE_VALIDATION;
  } else if (approved === reqs.length && rejected === 0) {
    event.status = STATUS.FULLY_APPROVED;
  } else if (approved > 0 && rejected > 0) {
    event.status = STATUS.PARTIALLY_APPROVED;
  } else if (approved === 0 && rejected > 0) {
    event.status = STATUS.RESOURCE_CONFLICT;
  } else {
    event.status = STATUS.PARTIALLY_APPROVED;
  }
}

// ---- API
app.get("/api/health", async (req, res) => {
  await readDB();
  const changed = cleanupExpiredLocks();
  if (changed) await writeDB();
  res.json({ ok: true });
});

app.get("/api/resources", async (req, res) => {
  await readDB();
  res.json(db.data.resources);
});

app.get("/api/dashboard", async (req, res) => {
  await readDB();
  const changed = cleanupExpiredLocks();
  if (changed) await writeDB();

  const total = db.data.events.length;
  const deptPending = db.data.events.filter((e) => e.status === STATUS.DEPT_REVIEW).length;
  const committeePending = db.data.events.filter((e) => e.status === STATUS.COMMITTEE_REVIEW).length;
  const resourcePending = db.data.resourceRequests.filter((r) => r.status === "pending").length;
  const conflicts = db.data.events.filter((e) => [STATUS.CONFLICT_DETECTED, STATUS.RESOURCE_CONFLICT].includes(e.status)).length;

  res.json({
    stats: { total, deptPending, committeePending, resourcePending, conflicts },
    events: db.data.events,
    locks: db.data.locks,
    resourceRequests: db.data.resourceRequests,
    approvalLogs: db.data.approvalLogs.slice(-50).reverse(),
    executionLogs: db.data.executionLogs.slice(-50).reverse()
  });
});

// STEP 1: Create proposal (with conflict detection)
app.post("/api/events", async (req, res) => {
  await readDB();
  const changed = cleanupExpiredLocks();
  if (changed) await writeDB();

  const { name, startMs, endMs, venueId, participants, requiredResources = [], notes = "" } = req.body;

  if (!name || !startMs || !endMs || !venueId || !participants) {
    return res.status(400).json({ message: "Missing required fields" });
  }
  if (!(startMs < endMs)) return res.status(400).json({ message: "End must be after start" });

  const vc = detectVenueConflict(venueId, startMs, endMs);
  if (vc.conflict) {
    return res.status(409).json({ message: `Conflict with "${vc.withEventName}"`, conflict: vc });
  }

  const event = {
    id: nanoid(),
    name,
    startMs,
    endMs,
    venueId,
    participants,
    requiredResources,
    notes,
    status: STATUS.DEPT_REVIEW,
    createdAt: Date.now()
  };

  db.data.events.push(event);
  logApproval(event.id, "coordinator", "Submitted proposal", "Status → Dept Review");

  await writeDB();
  res.json(event);
});

// STEP 2: Dept review
app.post("/api/events/:id/dept", async (req, res) => {
  await readDB();
  const { action, comments = "" } = req.body; // approve/reject/modify
  const e = db.data.events.find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ message: "Not found" });

  if (action === "approve") {
    // dept approves => committee review
    logApproval(e.id, "dept", "Approved", comments || "Forward to committee");
    e.status = STATUS.COMMITTEE_REVIEW;
    logApproval(e.id, "system", "Forwarded to committee", "Status → Committee Review");
  } else if (action === "reject") {
    e.status = STATUS.DEPT_REJECTED;
    logApproval(e.id, "dept", "Rejected", comments || "");
  } else if (action === "modify") {
    e.status = STATUS.MOD_REQUIRED;
    logApproval(e.id, "dept", "Modification required", comments || "");
  } else {
    return res.status(400).json({ message: "Invalid action" });
  }

  await writeDB();
  res.json(e);
});

// STEP 3: Committee review
app.post("/api/events/:id/committee", async (req, res) => {
  await readDB();
  const changed = cleanupExpiredLocks();
  if (changed) await writeDB();

  const { action, comments = "" } = req.body; // approve/reject/conflict
  const e = db.data.events.find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ message: "Not found" });

  if (action === "reject") {
    e.status = STATUS.COMMITTEE_REJECTED;
    logApproval(e.id, "committee", "Rejected", comments);
  } else if (action === "conflict") {
    e.status = STATUS.CONFLICT_DETECTED;
    logApproval(e.id, "committee", "Conflict detected", comments);
  } else if (action === "approve") {
    // double-check venue conflict right before approval
    const vc = detectVenueConflict(e.venueId, e.startMs, e.endMs, e.id);
    if (vc.conflict) {
      e.status = STATUS.CONFLICT_DETECTED;
      logApproval(e.id, "committee", "Conflict detected", `Auto: conflict with ${vc.withEventName}`);
      await writeDB();
      return res.status(409).json({ message: "Conflict detected on approval", conflict: vc, event: e });
    }

    e.status = STATUS.COMMITTEE_APPROVED;
    logApproval(e.id, "committee", "Approved", comments || "");
    lockResourcesForEvent(e);
    createResourceRequests(e);
    e.status = STATUS.RESOURCE_VALIDATION;
    logApproval(e.id, "system", "Resource requests created", "Status → Resource Validation");
  } else {
    return res.status(400).json({ message: "Invalid action" });
  }

  await writeDB();
  res.json(e);
});

// STEP 4: Resource manager approves/rejects a resource request
app.post("/api/resource-requests/:rid/review", async (req, res) => {
  await readDB();
  const changed = cleanupExpiredLocks();
  if (changed) await writeDB();

  const { action, comments = "" } = req.body; // approve/reject
  const rr = db.data.resourceRequests.find((x) => x.id === req.params.rid);
  if (!rr) return res.status(404).json({ message: "Not found" });

  const e = db.data.events.find((x) => x.id === rr.eventId);
  if (!e) return res.status(404).json({ message: "Event not found" });

  // availability check (resource qty - locks)
  const resource = db.data.resources.find((r) => r.id === rr.resourceId);
  const baseQty = resource?.qty ?? 0;
  const locked = lockedQty(rr.resourceId, e.startMs, e.endMs);
  const available = Math.max(0, baseQty - locked);

  if (action === "approve") {
    if (rr.qty > available) {
      rr.status = "rejected";
      rr.comments = `Auto-rejected: insufficient availability (need ${rr.qty}, available ${available})`;
      rr.reviewedAt = Date.now();
      logApproval(e.id, "resource", `Rejected: ${rr.resourceId}`, rr.comments);
    } else {
      rr.status = "approved";
      rr.comments = comments || "Approved";
      rr.reviewedAt = Date.now();
      logApproval(e.id, "resource", `Approved: ${rr.resourceId}`, rr.comments);
    }
  } else if (action === "reject") {
    rr.status = "rejected";
    rr.comments = comments || "Rejected";
    rr.reviewedAt = Date.now();
    logApproval(e.id, "resource", `Rejected: ${rr.resourceId}`, rr.comments);
  } else {
    return res.status(400).json({ message: "Invalid action" });
  }

  recomputeEventFinalStatus(e.id);

  await writeDB();
  res.json({ rr, event: e });
});

// STEP 5: Execution
app.post("/api/events/:id/start", async (req, res) => {
  await readDB();
  const e = db.data.events.find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ message: "Not found" });

  if (![STATUS.FULLY_APPROVED, STATUS.PARTIALLY_APPROVED].includes(e.status)) {
    return res.status(400).json({ message: "Event not approved to start" });
  }

  e.status = STATUS.ONGOING;
  db.data.executionLogs.push({
    id: nanoid(),
    eventId: e.id,
    type: "status",
    message: `Event started: ${e.name}`,
    ts: Date.now()
  });

  await writeDB();
  res.json(e);
});

app.post("/api/events/:id/log", async (req, res) => {
  await readDB();
  const e = db.data.events.find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ message: "Not found" });

  const { type, message } = req.body; // volunteer/resource
  if (!type || !message) return res.status(400).json({ message: "type and message required" });

  db.data.executionLogs.push({
    id: nanoid(),
    eventId: e.id,
    type,
    message,
    ts: Date.now()
  });

  await writeDB();
  res.json({ ok: true });
});

app.post("/api/events/:id/complete", async (req, res) => {
  await readDB();
  const e = db.data.events.find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ message: "Not found" });

  e.status = STATUS.COMPLETED;

  // release locks for this event
  db.data.locks = db.data.locks.filter((l) => l.eventId !== e.id);

  db.data.executionLogs.push({
    id: nanoid(),
    eventId: e.id,
    type: "status",
    message: `Event completed: ${e.name} — locks released`,
    ts: Date.now()
  });

  await writeDB();
  res.json(e);
});

app.listen(PORT, async () => {
  await readDB();
  console.log(`✅ Backend running on http://localhost:${PORT}`);
});

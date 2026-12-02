import { Timestamp } from "firebase-admin/firestore";

const AUDIT_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export function auditEventExpiresAt() {
  return Timestamp.fromMillis(Date.now() + AUDIT_EVENT_RETENTION_MS);
}

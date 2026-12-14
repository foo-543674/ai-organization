import type { DatabaseSync } from "node:sqlite";

/** Runs the writes in one IMMEDIATE transaction: all of them are stored, or none is. */
export const inTransaction = <T>(db: DatabaseSync, write: () => T): T => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (cause) {
    db.exec("ROLLBACK");
    throw cause;
  }
};

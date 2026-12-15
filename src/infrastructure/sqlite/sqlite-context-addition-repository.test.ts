import { expect, it } from "vitest";
import type { ContextText } from "../../domain/context-text.js";
import type {
  AgentId,
  ContextAdditionId,
  EscalationId,
  OrganizationId,
  TaskId,
} from "../../domain/ids.js";
import { openDatabase } from "./open-database.js";
import { sqliteContextAdditionRepository } from "./sqlite-context-addition-repository.js";

it("isolates additions by organization and enforces placement and location", async () => {
  const db = openDatabase(":memory:");
  try {
    db.exec(`INSERT INTO tasks VALUES ('t','org','compare',0,'a',1,2,'done');
             INSERT INTO escalations VALUES ('q','org','t','a','which?',1,'A','fast',2);`);
    const additions = sqliteContextAdditionRepository(db);
    const item = {
      id: "c" as ContextAdditionId,
      organizationId: "org" as OrganizationId,
      escalationId: "q" as EscalationId,
      taskId: "t" as TaskId,
      layer: "purpose-context",
      owner: "organization",
      placement: "applied",
      location: "/org/purpose-context.md",
      addedAt: new Date(3),
      addedBy: "curator" as AgentId,
      text: "note" as ContextText,
    } as const;
    await additions.record(item);
    expect(await additions.list(item.organizationId)).toEqual([item]);
    expect(await additions.list("other" as OrganizationId)).toEqual([]);
    expect(() => {
      db.exec("UPDATE context_additions SET location = NULL");
    }).toThrow();
    expect(() => {
      db.exec("UPDATE context_additions SET layer = 'one-off'");
    }).toThrow();
    expect(() => {
      db.exec("UPDATE context_additions SET layer = 'unknown'");
    }).toThrow();
  } finally {
    db.close();
  }
});

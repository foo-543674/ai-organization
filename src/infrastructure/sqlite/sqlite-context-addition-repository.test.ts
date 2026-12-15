import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { ContextText } from "../../domain/context-text.js";
import type {
  AgentId,
  ContextAdditionId,
  EscalationId,
  OrganizationId,
  TaskId,
} from "../../domain/ids.js";
import { migrations } from "./migrations.js";
import { openDatabase } from "./open-database.js";
import { sqliteContextAdditionRepository } from "./sqlite-context-addition-repository.js";

it("isolates additions by organization and enforces placement and location", async () => {
  const db = openDatabase(":memory:");
  try {
    db.exec(`INSERT INTO tasks (id, organization_id, request, created_at, claimed_by, claimed_at,
                                completed_at, artifact)
               VALUES ('t','org','compare',0,'a',1,2,'done');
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
    const owner = {
      ...item,
      id: "d" as ContextAdditionId,
      layer: "situational-way-of-thinking",
      owner: "owner",
      placement: "awaiting-owner-review",
      location: "/owner/situational-way-of-thinking.md",
      appended: "## 1970-01-01T00:00:00.003Z\n\nnote\n\n",
    } as const;
    await additions.record(owner);
    expect(await additions.list(item.organizationId)).toEqual([owner, item]);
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

it("preserves the original review block for owner entries written before migration", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(migrations.slice(0, 4).join("\n"));
    db.exec(`INSERT INTO tasks (id, organization_id, request, created_at, claimed_by, claimed_at,
                                completed_at, artifact)
               VALUES ('t','org','compare',0,'a',1,2,'done');
             INSERT INTO escalations VALUES ('q','org','t','a','which?',1,'A','fast',1234);
             INSERT INTO context_additions VALUES ('c','org','q','t','universal-way-of-thinking',
               'awaiting-owner-review','owner.md','note','curator',2345);`);
    db.exec(migrations.slice(4).join("\n"));
    const rows = await sqliteContextAdditionRepository(db).list("org" as OrganizationId);
    const appended = "## Decision q (1970-01-01T00:00:01.234Z)\n\nnote\n\n";
    expect(rows).toMatchObject([{ appended }]);
  } finally {
    db.close();
  }
});

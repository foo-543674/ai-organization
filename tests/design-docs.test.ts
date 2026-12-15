import { CONTEXT_TEXT_MAX_LENGTH } from "../src/domain/context-text.js";
import { DECISION_JUDGMENT_MAX_LENGTH } from "../src/domain/decision-judgment.js";
import { DECISION_REASON_MAX_LENGTH } from "../src/domain/decision-reason.js";
import * as decisions from "../src/contract/escalations.js";
import * as context from "../src/contract/context-additions.js";
import { CONTEXT_LAYER_IDS, LAYER_OWNERS, WRITE_GATES } from "../src/domain/context-layer.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { ROLE_IDS, ROLES_STARTING_ON } from "../src/domain/role.js";

// Keeps the structured design documents (docs/design/*.yaml) internally consistent.

const undecided = z.object({ undecided: z.string().min(1) });
const listOrUndecided = z.union([z.array(z.string().min(1)).min(1), undecided]);

const rolesDoc = z.object({
  version: z.literal(1),
  events: z.array(z.object({ id: z.string().min(1), description: z.string().min(1) })).min(1),
  roles: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        summary: z.string().min(1),
        responsibilities: z.array(z.string().min(1)).min(1),
        authority: listOrUndecided,
        observes: listOrUndecided,
        starts_when: z.array(z.string().min(1)).min(1),
        judgment_criteria: listOrUndecided,
        metrics: listOrUndecided,
      }),
    )
    .min(1),
});

const layersDoc = z.object({
  version: z.literal(1),
  owners: z.array(z.object({ id: z.string().min(1), description: z.string().min(1) })).min(1),
  layers: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        owner: z.string().min(1),
        examples: z.array(z.string()),
      }),
    )
    .min(1),
  split_rules: z.array(z.object({ when: z.string(), then: z.array(z.string()).min(1) })),
  write_policy: z.array(z.object({ target: z.string(), gate: z.string(), note: z.string() })),
});

const load = (path: string): unknown => parse(readFileSync(path, "utf8"));
const duplicates = (ids: readonly string[]): string[] =>
  ids.filter((id, index) => ids.indexOf(id) !== index);

describe("docs/design/roles.yaml", () => {
  const doc = rolesDoc.parse(load("docs/design/roles.yaml"));
  const eventIds = doc.events.map((event) => event.id);

  it("has unique event and role ids", () => {
    expect(duplicates(eventIds)).toEqual([]);
    expect(duplicates(doc.roles.map((role) => role.id))).toEqual([]);
  });

  it("starts every role only on defined events", () => {
    const unknown = doc.roles.flatMap((role) =>
      role.starts_when.filter((event) => !eventIds.includes(event)).map((e) => `${role.id}:${e}`),
    );
    expect(unknown).toEqual([]);
  });

  it("defines the same roles as the domain code", () => {
    expect(doc.roles.map((role) => role.id).sort()).toEqual([...ROLE_IDS].sort());
  });

  it("starts the same roles on each event the app records as the domain code says", () => {
    for (const [kind, roles] of Object.entries(ROLES_STARTING_ON)) {
      expect(eventIds).toContain(kind);
      const starting = doc.roles.filter((role) => role.starts_when.includes(kind));
      expect(starting.map((role) => role.id).sort()).toEqual([...roles].sort());
    }
  });

  it("gives every event at least one role that starts on it", () => {
    const used = new Set(doc.roles.flatMap((role) => role.starts_when));
    expect(eventIds.filter((id) => !used.has(id))).toEqual([]);
  });
});

describe("docs/design/context-layers.yaml", () => {
  const doc = layersDoc.parse(load("docs/design/context-layers.yaml"));
  const ownerIds = doc.owners.map((owner) => owner.id);

  it("matches the domain layers, owners and write gates", () => {
    expect(doc.layers.map(({ id }) => id).sort()).toEqual([...CONTEXT_LAYER_IDS].sort());
    const owners = Object.fromEntries(doc.layers.map(({ id, owner }) => [id, owner]));
    const gates = Object.fromEntries(doc.write_policy.map(({ target, gate }) => [target, gate]));
    expect(owners).toEqual(LAYER_OWNERS);
    expect(gates).toEqual(WRITE_GATES);
  });

  it("has unique owner and layer ids", () => {
    expect(duplicates(ownerIds)).toEqual([]);
    expect(duplicates(doc.layers.map((layer) => layer.id))).toEqual([]);
  });

  it("assigns every layer to a defined owner", () => {
    expect(doc.layers.filter((layer) => !ownerIds.includes(layer.owner))).toEqual([]);
  });

  it("defines write policies only for defined owners", () => {
    expect(doc.write_policy.filter((policy) => !ownerIds.includes(policy.target))).toEqual([]);
  });
});

it("keeps HTTP context layer ids in sync with the domain", () => {
  const layerIds = context.addContextBody.shape.layer.options;
  expect([...layerIds].sort()).toEqual([...CONTEXT_LAYER_IDS].sort());
});

it("keeps HTTP text limits in sync with the domain", () => {
  expect(decisions.DECISION_JUDGMENT_MAX_LENGTH).toBe(DECISION_JUDGMENT_MAX_LENGTH);
  expect(decisions.DECISION_REASON_MAX_LENGTH).toBe(DECISION_REASON_MAX_LENGTH);
  expect(context.CONTEXT_TEXT_MAX_LENGTH).toBe(CONTEXT_TEXT_MAX_LENGTH);
});

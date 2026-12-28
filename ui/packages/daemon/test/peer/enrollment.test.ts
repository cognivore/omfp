/** Two administrative accounts enroll the same project in one direction (DMN-1751). */
import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import {
  acceptSeat,
  accepts,
  authorise,
  channelId,
  enrolled,
  importId,
  importSeats,
  Seat,
  workerGrant,
} from "../../src/peer/enrollment.ts";
import { fixture, token } from "./fixture.ts";

// spec: DMN-1751
test("each direction needs its own enrollment and a matching full native account in that project", () => {
  using f = fixture();
  expect(importSeats(f.root, f.project)).toEqual([]);
  f.write([], [f.incoming]);
  const incoming = authorise(f.root, `Bearer ${token}`);
  if (!incoming) throw new Error("Missing enrolled sender");
  const seat = acceptSeat(f.root, incoming);
  expect(seat.identity).toMatchObject({ node: "home", kind: "claude", account: "personal", id: "Home" });
  expect(JSON.stringify(seat)).not.toContain(f.root);
  expect(JSON.stringify(seat)).not.toContain(token);
  expect(JSON.stringify(seat)).not.toContain("person@");
  expect(authorise(f.root, `Bearer ${"b".repeat(64)}`)).toBeUndefined();
  expect(authorise(f.root, null)).toBeUndefined();
  expect(importSeats(f.root, f.project)).toEqual([]);
  for (const changed of [
    { tools: "omfp" },
    { account: "office" },
    { access: "supervised" },
    { login: undefined },
    { workspaces: [f.home] },
  ]) {
    f.profile(changed);
    expect(() => acceptSeat(f.root, incoming)).toThrow();
  }
  f.profile({ login: "changed@example.invalid" });
  expect(acceptSeat(f.root, incoming).revision).not.toBe(seat.revision);
  f.write([f.outgoing], []);
  expect(authorise(f.root, `Bearer ${token}`)).toBeUndefined();
  expect(importSeats(f.root, f.home)).toEqual([]);
  const [send] = importSeats(f.root, f.project);
  if (!send) throw new Error("Missing enrolled recipient");
  expect(accepts(send, seat)).toBe(true);
  expect(accepts({ ...send, node: "other" }, seat)).toBe(false);
  expect(importId("work", send)).not.toBe(importId("other", send));
  expect(importId("work", send)).not.toBe(importId("work", { ...send, token: "d".repeat(64) }));
  expect(() => Seat({ ...seat, identity: { ...seat.identity, tools: "omfp" } })).toThrow();
});
// spec: DMN-1751
test("duplicate keys, ambiguous origins and readable enrollment files are refused before contacting a peer", () => {
  using f = fixture();
  for (const origin of [
    "http://somewhere.invalid",
    "https://user:pass@example.invalid",
    "https://example.invalid/path",
    "file:///tmp/x",
    "http://127.0.0.1:88?key=x",
    "https://example.invalid/#x",
  ]) {
    f.write([{ ...f.outgoing, origin }], []);
    expect(() => importSeats(f.root, f.project)).toThrow("peers.json");
  }
  f.write([f.outgoing], [f.incoming]);
  expect(() => importSeats(f.root, f.project)).toThrow("peers.json");
  f.write([{ ...f.outgoing, origin: "https://example.invalid" }], []);
  expect(importSeats(f.root, f.project)).toHaveLength(1);
  chmodSync(f.file, 0o644);
  expect(() => importSeats(f.root, f.project)).toThrow("peers.json");
});

// spec: DMN-2111
test("archived peer imports, exports, profiles and nodes stop new offers while preserving existing grants", () => {
  using f = fixture();
  const writeRaw = (data: unknown) => writeFileSync(f.file, JSON.stringify(data), { mode: 0o600 });

  // Baseline active export and import identities.
  f.write([], [f.incoming]);
  const baselineRule = authorise(f.root, `Bearer ${token}`);
  if (!baselineRule) throw new Error("Missing baseline export rule");
  const baseline = enrolled(f.root, baselineRule);
  const baseChannel = channelId(baselineRule);

  // Archiving the export rule refuses acceptSeat/default enrolled, but keeps channelId, workerGrant and allowArchived intact.
  f.write([], [{ ...f.incoming, archived: true }]);
  const archivedExport = authorise(f.root, `Bearer ${token}`);
  if (!archivedExport) throw new Error("Archived export must still authenticate existing runs");
  expect(channelId(archivedExport)).toBe(baseChannel);
  expect(() => acceptSeat(f.root, archivedExport)).toThrow();
  const resumed = enrolled(f.root, archivedExport, { allowArchived: true });
  expect(resumed.seat.revision).toBe(baseline.seat.revision);
  expect(
    workerGrant(f.root, f.project, baseline.binding.revision, {
      source: f.incoming.source,
      project: f.incoming.project,
      channel: baseChannel,
      grant: baseline.seat.revision,
      until: Date.now() + 60_000,
    }),
  ).toEqual({ staging: undefined });

  // Archiving via top-level archivedNodes behaves identically.
  writeRaw({ version: 1, imports: [], exports: [f.incoming], archivedNodes: [f.incoming.source] });
  const nodeArchivedExport = authorise(f.root, `Bearer ${token}`);
  if (!nodeArchivedExport) throw new Error("Node-archived export must still authenticate existing runs");
  expect(channelId(nodeArchivedExport)).toBe(baseChannel);
  expect(() => acceptSeat(f.root, nodeArchivedExport)).toThrow();
  expect(enrolled(f.root, nodeArchivedExport, { allowArchived: true }).seat.revision).toBe(baseline.seat.revision);

  // Archiving the backing local profile in harnesses.json also blocks new peer offers while keeping allowArchived working.
  f.write([], [f.incoming]);
  f.profile({ archived: true });
  const unarchivedExport = authorise(f.root, `Bearer ${token}`);
  if (!unarchivedExport) throw new Error("Missing export rule");
  expect(() => acceptSeat(f.root, unarchivedExport)).toThrow();
  expect(enrolled(f.root, unarchivedExport, { allowArchived: true }).seat.revision).toBe(baseline.seat.revision);

  // Archived imports are hidden from default importSeats, still available with includeArchived, with identical importId.
  f.write([f.outgoing], []);
  const [activeSend] = importSeats(f.root, f.project);
  if (!activeSend) throw new Error("Missing active import");
  const baseImportId = importId("work", activeSend);
  f.write([{ ...f.outgoing, archived: true }], []);
  expect(importSeats(f.root, f.project)).toEqual([]);
  const [archivedSend] = importSeats(f.root, f.project, { includeArchived: true });
  if (!archivedSend) throw new Error("Archived import must remain resolvable for existing runs");
  expect(importId("work", archivedSend)).toBe(baseImportId);

  writeRaw({ version: 1, imports: [f.outgoing], exports: [], archivedNodes: [f.outgoing.node] });
  expect(importSeats(f.root, f.project)).toEqual([]);
  const [nodeArchivedSend] = importSeats(f.root, f.project, { includeArchived: true });
  if (!nodeArchivedSend) throw new Error("Node-archived import must remain resolvable for existing runs");
  expect(importId("work", nodeArchivedSend)).toBe(baseImportId);

  // Invalid archived / archivedNodes fail closed.
  writeRaw({ version: 1, imports: [{ ...f.outgoing, archived: 1 }], exports: [] });
  expect(() => importSeats(f.root, f.project)).toThrow("peers.json");
  writeRaw({ version: 1, imports: [f.outgoing], exports: [], archivedNodes: ["bad node!"] });
  expect(() => importSeats(f.root, f.project)).toThrow("peers.json");
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  loadHomeFixture,
  startSimulatedHub,
} from "./support/simulated-hub.mjs";

// Rooms of the home as the owner asks for them: deleting one with devices in
// it, the order of the rooms, hiding one, and all of it back.

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const HOME_REF = "spruthub://hub/sim-apartment-01";
const ROOM = {
  hallway: 1,
  corridor: 2,
  living: 3,
  kitchen: 4,
  bedroom: 5,
  nursery: 6, // where the hub puts the devices of a deleted room
  study: 7,
  bathroom: 8,
  balcony: 30,
};
const roomRef = (id) => `${HOME_REF}/room/${id}`;
const accessoryRef = (id) => `${HOME_REF}/accessory/${id}`;

async function setup(t, mutateFixture, hubOptions) {
  const fixture = await loadHomeFixture("apartment");
  mutateFixture?.(fixture);
  const hub = await startSimulatedHub(fixture, hubOptions);
  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "sprut-agent-rooms-"),
  );
  const clients = [];
  const connect = async () => {
    const client = new Client({ name: "rooms-test", version: "1.0.0" });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["src/server.mjs"],
        cwd: projectRoot,
        env: {
          PATH: process.env.PATH,
          ...hub.connectionEnv(),
          SPRUTHUB_TIMEOUT_MS: "1000",
          SPRUT_AGENT_STATE_DIR: stateDirectory,
        },
        stderr: "pipe",
      }),
    );
    return client;
  };
  t.after(async () => {
    for (const client of clients) await client.close();
    await hub.close();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  return { hub, client: await connect(), connect };
}

async function callRaw(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  return {
    isError: result.isError === true,
    body: result.structuredContent ?? JSON.parse(result.content[0].text),
  };
}

async function call(client, name, args) {
  const { isError, body } = await callRaw(client, name, args);
  assert.equal(isError, false, JSON.stringify(body));
  return body;
}

async function callError(client, name, args) {
  const { isError, body } = await callRaw(client, name, args);
  assert.equal(isError, true, JSON.stringify(body));
  return body;
}

const prepare = (client, input) =>
  call(client, "prepare_native_change", {
    reason: "Владелец попросил",
    ...input,
  });
const apply = (client, { change_ref: changeRef }) =>
  call(client, "apply_native_change", { change_ref: changeRef });
const undo = (client, { change_ref: changeRef }, extra = {}) =>
  call(client, "restore_native_change", { change_ref: changeRef, ...extra });

async function make(client, input) {
  const applied = await apply(client, await prepare(client, input));
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  return applied;
}

// The home as the owner sees it: rooms in their order, with their devices.
function rooms(hub) {
  return hub.state.rooms
    .toSorted((left, right) => left.order - right.order)
    .map(({ id, name, order, visible }) => ({
      name,
      order,
      visible,
      devices: hub.state.accessories
        .filter(({ roomId }) => roomId === id)
        .map(({ name: device }) => device)
        .toSorted(),
    }));
}

const names = (hub) => rooms(hub).map(({ name }) => name);
const devicesIn = (hub, id) =>
  hub.state.accessories.filter(({ roomId }) => roomId === id);
const roomNamed = (hub, name) =>
  hub.state.rooms.find((room) => room.name === name);
const sent = (hub, method) =>
  hub.requests.filter((request) => request.method === method);

const deleteStudy = {
  operation: "room_delete",
  target_ref: roomRef(ROOM.study),
};

test("the overview lists rooms in the owner's order and tells which are hidden", async (t) => {
  const { client } = await setup(t, (fixture) => {
    fixture.rooms = fixture.rooms.map((room, index, all) => ({
      ...room,
      order: all.length - index,
      visible: room.id !== ROOM.bathroom,
    }));
  });
  const { rooms: listed } = await call(client, "home_overview", {
    home_ref: HOME_REF,
  });
  assert.deepEqual(
    listed.map(({ name }) => name),
    [
      "Балкон",
      "Ванная",
      "Кабинет",
      "Детская спальня",
      "Спальня",
      "Кухня",
      "Гостиная",
      "Коридор",
      "Прихожая",
    ],
  );
  assert.deepEqual(
    listed.filter(({ hidden }) => hidden).map(({ name }) => name),
    ["Ванная"],
  );
  const bathroom = await call(client, "get_entity", {
    entity_ref: roomRef(ROOM.bathroom),
  });
  assert.equal(bathroom.entity.hidden, true);
});

test("rooms named are put first in that order, the rest keep theirs, and undo returns the former order", async (t) => {
  const { hub, client } = await setup(t, (fixture) => {
    fixture.rooms.find(({ id }) => id === ROOM.corridor).visible = false;
  });
  const before = rooms(hub);
  const prepared = await prepare(client, {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.kitchen), roomRef(ROOM.living)],
  });
  assert.equal(prepared.status, "prepared");
  assert.deepEqual(hub.writes(), []);
  const applied = await apply(client, prepared);
  assert.equal(applied.status, "applied");
  // As the hub's own web client numbers them: hidden rooms come last.
  const wanted = [
    "Кухня",
    "Гостиная",
    "Прихожая",
    "Спальня",
    "Детская спальня",
    "Кабинет",
    "Ванная",
    "Балкон",
    "Коридор",
  ];
  assert.deepEqual(names(hub), wanted);
  assert.deepEqual(
    applied.rooms_after.map(({ name }) => name),
    wanted,
  );
  assert.equal(sent(hub, "room.orders").length, 1);

  const again = await prepare(client, {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.living)],
    position: 1,
  });
  assert.equal(again.status, "already_desired");

  const undone = await undo(client, applied);
  assert.equal(undone.status, "restored");
  assert.deepEqual(rooms(hub), before);
});

test("an order the owner has changed since is left, and a later change of the agent is undone first", async (t) => {
  const { hub, client } = await setup(t);
  const first = await make(client, {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.balcony)],
  });
  const second = await make(client, {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.kitchen)],
  });
  const early = await undo(client, first);
  assert.equal(early.status, "conflict");
  assert.equal(early.conflict_reason, "later_owned_change");
  assert.equal(early.restore_first_change_ref, second.change_ref);
  assert.equal((await undo(client, second)).status, "restored");

  roomNamed(hub, "Балкон").order = 2;
  roomNamed(hub, "Прихожая").order = 1;
  const byHand = rooms(hub);
  const late = await undo(client, first);
  assert.equal(late.status, "conflict");
  assert.equal(late.conflict_reason, "manual_change");
  assert.deepEqual(rooms(hub), byHand);
});

test("an order prepared before the owner moved the rooms is not written over theirs", async (t) => {
  const { hub, client } = await setup(t);
  const prepared = await prepare(client, {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.balcony)],
  });
  roomNamed(hub, "Кухня").order = 5;
  roomNamed(hub, "Спальня").order = 4;
  const applied = await apply(client, prepared);
  assert.equal(applied.status, "conflict");
  assert.equal(applied.conflict_reason, "rooms_changed_since");
  assert.deepEqual(hub.writes(), []);
});

test("a room is hidden and shown again", async (t) => {
  const { hub, client } = await setup(t);
  const hidden = await make(client, {
    operation: "room_visible",
    target_ref: roomRef(ROOM.study),
    value: false,
  });
  assert.equal(roomNamed(hub, "Кабинет").visible, false);
  const { rooms: listed } = await call(client, "home_overview", {
    home_ref: HOME_REF,
  });
  assert.deepEqual(
    listed.filter((room) => room.hidden).map(({ name }) => name),
    ["Кабинет"],
  );
  assert.equal((await undo(client, hidden)).status, "restored");
  assert.equal(roomNamed(hub, "Кабинет").visible, true);
  assert.equal(roomNamed(hub, "Кабинет").name, "Кабинет");
});

test("a room is deleted with its devices put where the owner said, and undo brings back both", async (t) => {
  const { hub, client } = await setup(t, (fixture) => {
    fixture.rooms.find(({ id }) => id === ROOM.study).visible = false;
  });
  const before = rooms(hub);
  const inStudy = devicesIn(hub, ROOM.study).map(({ name }) => name);
  assert.ok(inStudy.length > 1);

  const prepared = await prepare(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.next?.tool, "apply_native_change");
  assert.deepEqual(prepared.devices.map(({ name }) => name).toSorted(), [
    ...inStudy.toSorted(),
  ]);
  assert.equal(prepared.devices_go_to.name, "Ванная");
  assert.deepEqual(hub.writes(), []);

  const applied = await apply(client, prepared);
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(roomNamed(hub, "Кабинет"), undefined);
  const inBathroom = devicesIn(hub, ROOM.bathroom).map(({ name }) => name);
  for (const name of inStudy) assert.ok(inBathroom.includes(name), name);
  assert.ok(applied.devices.every(({ room }) => room.name === "Ванная"));

  const undone = await undo(client, applied);
  assert.equal(undone.status, "restored", JSON.stringify(undone));
  assert.deepEqual(rooms(hub), before);
  assert.equal(undone.recreated_room.name, "Кабинет");
  assert.equal(
    undone.recreated_room.ref,
    roomRef(roomNamed(hub, "Кабинет").id),
  );
  const writes = hub.writes().length;
  assert.equal((await undo(client, applied)).status, "restored");
  assert.equal(hub.writes().length, writes);
});

test("without a room named for the devices the owner hears of it first, and the answer tells where the hub put them", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const inStudy = devicesIn(hub, ROOM.study);
  const prepared = await prepare(client, deleteStudy);
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.next, undefined);
  assert.match(prepared.tell_owner, /room_ref/);
  const applied = await apply(client, prepared);
  assert.equal(applied.status, "applied");
  assert.equal(applied.devices.length, inStudy.length);
  assert.ok(
    applied.devices.every(({ room }) => room.name === "Детская спальня"),
  );
  assert.deepEqual(sent(hub, "accessory.update"), []);
  assert.equal((await undo(client, applied)).status, "restored");
  assert.deepEqual(rooms(hub), before);
});

test("an empty room is deleted at once", async (t) => {
  const { hub, client } = await setup(t, (fixture) => {
    fixture.accessories = fixture.accessories.filter(
      ({ roomId }) => roomId !== ROOM.balcony,
    );
  });
  const prepared = await prepare(client, {
    operation: "room_delete",
    target_ref: roomRef(ROOM.balcony),
  });
  assert.equal(prepared.tell_owner, undefined);
  assert.equal(prepared.next?.tool, "apply_native_change");
  assert.equal((await apply(client, prepared)).status, "applied");
  assert.equal(roomNamed(hub, "Балкон"), undefined);
});

test("undo leaves a device the owner has moved since and names it", async (t) => {
  const { hub, client } = await setup(t);
  const [first] = devicesIn(hub, ROOM.study);
  const applied = await make(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  first.roomId = ROOM.kitchen;
  const undone = await undo(client, applied);
  assert.equal(undone.status, "restored");
  assert.equal(first.roomId, ROOM.kitchen);
  assert.deepEqual(
    undone.devices_left.map(({ ref, reason, room }) => ({
      ref,
      reason,
      room: room.name,
    })),
    [
      {
        ref: accessoryRef(first.id),
        reason: "changed_since",
        room: "Кухня",
      },
    ],
  );
});

test("a room that got a device, or another name, since the deletion was prepared is not deleted", async (t) => {
  const { hub, client } = await setup(t);
  const withNewDevice = await prepare(client, deleteStudy);
  devicesIn(hub, ROOM.hallway)[0].roomId = ROOM.study;
  const refused = await apply(client, withNewDevice);
  assert.equal(refused.status, "conflict");
  assert.equal(refused.conflict_reason, "room_changed_since");

  const renamed = await prepare(client, deleteStudy);
  roomNamed(hub, "Кабинет").name = "Мастерская";
  assert.equal((await apply(client, renamed)).status, "conflict");
  assert.deepEqual(hub.writes(), []);
});

test("a deletion that cannot be is refused with what to give", async (t) => {
  const { hub, client } = await setup(t);
  const missing = await callError(client, "prepare_native_change", {
    operation: "room_delete",
    target_ref: roomRef(999),
    reason: "Нет такой",
  });
  assert.equal(missing.error.code, "room_not_found");
  const itself = await callError(client, "prepare_native_change", {
    ...deleteStudy,
    room_ref: roomRef(ROOM.study),
    reason: "Туда же",
  });
  assert.equal(itself.error.code, "invalid_native_value");
  assert.ok(itself.contract);
  const nowhere = await callError(client, "prepare_native_change", {
    ...deleteStudy,
    room_ref: roomRef(999),
    reason: "В никуда",
  });
  assert.equal(nowhere.error.code, "room_not_found");
  const twice = await callError(client, "prepare_native_change", {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.study), roomRef(ROOM.study)],
    reason: "Дважды",
  });
  assert.equal(twice.error.code, "invalid_native_value");
  assert.deepEqual(hub.writes(), []);
});

test("a deletion whose moves or whose answer are lost is finished by the same call, the room staying until it is empty", async (t) => {
  const { hub, client } = await setup(t);
  const inStudy = devicesIn(hub, ROOM.study).map(({ id }) => id);
  const prepared = await prepare(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  // One move never reached the hub: the room is not deleted from under it.
  hub.loseNext("accessory.update");
  const partly = await apply(client, prepared);
  assert.equal(partly.status, "uncertain", JSON.stringify(partly));
  assert.equal(partly.next.tool, "apply_native_change");
  assert.deepEqual(
    partly.devices_left.map(({ reason, room }) => [reason, room.name]),
    [["not_confirmed", "Кабинет"]],
  );
  assert.equal(sent(hub, "room.delete").length, 0);

  const read = await call(client, "get_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(read.status, "uncertain");
  assert.equal(sent(hub, "accessory.update").length, inStudy.length);

  // The deletion never reached the hub either.
  hub.loseNext("room.delete");
  const lost = await apply(client, prepared);
  assert.equal(lost.status, "uncertain");
  assert.equal(lost.devices_left, undefined);
  assert.ok(roomNamed(hub, "Кабинет"));
  assert.equal(lost.next.tool, "apply_native_change");

  // Done, with the answer lost.
  hub.state.faults.droppedReply.push({ method: "room.delete", remaining: 1 });
  const done = await apply(client, prepared);
  assert.equal(done.status, "applied", JSON.stringify(done));
  assert.equal(roomNamed(hub, "Кабинет"), undefined);
  for (const id of inStudy) {
    assert.equal(
      hub.state.accessories.find((device) => device.id === id).roomId,
      ROOM.bathroom,
    );
  }
});

test("an undo stopped half way is finished by the same call, and never makes two rooms", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const applied = await make(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  // The hub made the room, its answer was lost: it may be the owner's own.
  hub.state.faults.droppedReply.push({ method: "room.create", remaining: 1 });
  const unknown = await undo(client, applied);
  assert.equal(unknown.status, "uncertain");
  assert.equal(unknown.candidate_rooms.length, 1);
  assert.equal(unknown.candidate_rooms[0].name, "Кабинет");
  assert.equal((await undo(client, applied)).status, "uncertain");
  assert.equal(sent(hub, "room.create").length, 1);

  // The room is not there after all: asked on purpose, it is made again.
  hub.state.rooms = hub.state.rooms.filter(({ name }) => name !== "Кабинет");
  assert.equal((await undo(client, applied)).status, "uncertain");
  hub.loseNext("accessory.update");
  const partly = await undo(client, applied, { resend_unconfirmed: true });
  assert.equal(partly.status, "uncertain", JSON.stringify(partly));
  assert.equal(partly.next.tool, "restore_native_change");
  assert.equal(sent(hub, "room.create").length, 2);
  const done = await undo(client, applied);
  assert.equal(done.status, "restored", JSON.stringify(done));
  assert.equal(sent(hub, "room.create").length, 2);
  assert.deepEqual(rooms(hub), before);
});

test("a deletion stopped half way is undone too, in the room that is still there", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const busy = { code: -32000, message: "busy" };
  for (const stop of [
    () => hub.loseNext("accessory.update"),
    () => hub.refuseNext("room.delete", busy),
  ]) {
    const prepared = await prepare(client, {
      ...deleteStudy,
      room_ref: roomRef(ROOM.bathroom),
    });
    stop();
    assert.equal((await apply(client, prepared)).status, "uncertain");
    const undone = await undo(client, prepared);
    assert.equal(undone.status, "restored", JSON.stringify(undone));
    assert.deepEqual(rooms(hub), before);
    assert.equal(roomNamed(hub, "Кабинет").id, ROOM.study);
  }
});

test("a room is not deleted while the hub refuses, and the answer tells what it said", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const busy = { code: -32000, message: "busy" };
  // Nothing was moved yet: nothing was done.
  const whole = await prepare(client, deleteStudy);
  hub.refuseNext("room.delete", busy);
  const refused = await callError(client, "apply_native_change", {
    change_ref: whole.change_ref,
  });
  assert.equal(refused.hub_effect, "not_applied");
  assert.deepEqual(rooms(hub), before);

  const prepared = await prepare(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  hub.refuseNext("accessory.update", busy);
  const partly = await apply(client, prepared);
  assert.equal(partly.status, "uncertain");
  assert.deepEqual(
    partly.devices_left.map(({ reason, room }) => [reason, room.name]),
    [["hub_refused", "Кабинет"]],
  );
  assert.equal(partly.next.tool, "apply_native_change");
  hub.refuseNext("room.delete", busy);
  const still = await apply(client, prepared);
  assert.equal(still.status, "uncertain");
  assert.match(JSON.stringify(still.rejection), /busy/);
  const applied = await apply(client, prepared);
  assert.equal(applied.status, "applied");
  assert.equal(applied.rejection, undefined);
  assert.ok(applied.devices.every(({ room }) => room.name === "Ванная"));
});

test("a deletion goes on after a lost read, taking a device put back into the room", async (t) => {
  let hasMoved = false;
  const { hub, client } = await setup(t, undefined, {
    onRequest: ({ method }) => {
      if (method !== "accessory.update" || hasMoved) return;
      hasMoved = true;
      hub.loseNext("accessory.list");
    },
  });
  const [device] = devicesIn(hub, ROOM.study);
  const prepared = await prepare(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  const partly = await apply(client, prepared);
  assert.equal(partly.status, "uncertain", JSON.stringify(partly));
  assert.equal(partly.next.tool, "apply_native_change");
  assert.ok(roomNamed(hub, "Кабинет"));
  device.roomId = ROOM.study;
  const done = await apply(client, prepared);
  assert.equal(done.status, "applied", JSON.stringify(done));
  assert.equal(device.roomId, ROOM.bathroom);
  assert.equal(done.devices_left, undefined);
});

test("an earlier deletion waits until the undo of a later order is done", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const refs = [];
  for (const input of [
    {
      operation: "room_delete",
      target_ref: roomRef(ROOM.bathroom),
      room_ref: roomRef(ROOM.nursery),
    },
    {
      operation: "room_order",
      target_ref: HOME_REF,
      room_refs: [roomRef(ROOM.study), roomRef(ROOM.kitchen)],
      position: 5,
    },
  ]) {
    refs.push((await make(client, input)).change_ref);
  }
  hub.refuseNext("room.orders", { code: -32000, message: "busy" });
  const all = { change_refs: refs };
  const partly = await call(client, "restore_native_change", all);
  assert.equal(partly.status, "incomplete");
  assert.equal(roomNamed(hub, "Ванная"), undefined);
  assert.equal((await call(client, "restore_native_change", all)).status, "ok");
  assert.deepEqual(rooms(hub), before);
});

test("what waits for the undo of a moved device passes the waiting on", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const [device] = devicesIn(hub, ROOM.corridor);
  const refs = [];
  for (const input of [
    {
      operation: "room_order",
      target_ref: HOME_REF,
      room_refs: [roomRef(ROOM.balcony)],
    },
    {
      operation: "room_delete",
      target_ref: roomRef(ROOM.corridor),
      room_ref: roomRef(ROOM.study),
    },
    {
      operation: "accessory_placement",
      target_ref: accessoryRef(device.id),
      room_ref: roomRef(ROOM.nursery),
    },
  ]) {
    refs.push((await make(client, input)).change_ref);
  }
  hub.loseNext("accessory.update");
  const all = { change_refs: refs };
  const partly = await call(client, "restore_native_change", all);
  assert.equal(partly.status, "incomplete");
  assert.equal((await call(client, "restore_native_change", all)).status, "ok");
  assert.deepEqual(rooms(hub), before);
});

test("one of two deleted rooms comes back alone, naming the devices that are elsewhere", async (t) => {
  const { hub, client } = await setup(t);
  const count = devicesIn(hub, ROOM.study).length;
  const study = await make(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  await make(client, {
    operation: "room_delete",
    target_ref: roomRef(ROOM.bathroom),
    room_ref: roomRef(ROOM.kitchen),
  });
  const undone = await undo(client, study);
  assert.equal(undone.status, "restored", JSON.stringify(undone));
  assert.equal(undone.devices_left.length, count);
  assert.ok(undone.devices_left.every(({ room }) => room.name === "Кухня"));
  assert.ok(roomNamed(hub, "Кабинет"));
  assert.equal(roomNamed(hub, "Ванная"), undefined);
});

test("a prepared change is never made to another room that got the number since", async (t) => {
  const { hub, client } = await setup(t);
  const wardrobe = () => ({
    operation: "room_create",
    target_ref: HOME_REF,
    name: "Гардероб",
  });
  const goes = {
    deleted: (_, target_ref) =>
      make(client, { operation: "room_delete", target_ref }),
    "taken back": (created) => undo(client, created),
  };
  for (const [how, go] of Object.entries(goes)) {
    const created = await make(client, wardrobe());
    const target_ref = roomRef(roomNamed(hub, "Гардероб").id);
    const intoIt = await prepare(client, {
      ...deleteStudy,
      room_ref: target_ref,
    });
    const hiding = await prepare(client, {
      operation: "room_visible",
      target_ref,
      value: false,
    });
    await go(created, target_ref);
    const hall = await make(client, { ...wardrobe(), name: "Холл" });
    assert.equal(roomRef(roomNamed(hub, "Холл").id), target_ref);
    for (const prepared of [intoIt, hiding, intoIt, hiding]) {
      const stopped = await apply(client, prepared);
      assert.equal(stopped.status, "conflict", `${how}: ${stopped.status}`);
      assert.equal(stopped.native_write_sent, false);
      assert.equal((await undo(client, prepared)).status, "not_owned");
    }
    assert.ok(roomNamed(hub, "Кабинет"));
    assert.equal(roomNamed(hub, "Холл").visible, true);
    await undo(client, hall);
  }
});

test("a change the hub refused or lost is not repeated in another room that got the number since", async (t) => {
  const changes = {
    "room.update": (target_ref) => ({
      operation: "room_visible",
      target_ref,
      value: false,
    }),
    "accessory.update": (room_ref) => ({
      operation: "accessory_placement",
      target_ref: accessoryRef(33),
      room_ref,
    }),
    "room.delete": (target_ref) => ({ operation: "room_delete", target_ref }),
    "room.orders": (first) => ({
      operation: "room_order",
      target_ref: HOME_REF,
      room_refs: [first],
      position: 1,
    }),
  };
  const { hub, client } = await setup(t);
  for (const [method, input] of Object.entries(changes)) {
    for (const how of ["refused", "lost"]) {
      const room = (name) => ({
        operation: "room_create",
        target_ref: HOME_REF,
        name,
      });
      await make(client, room("Гардероб"));
      const target_ref = roomRef(roomNamed(hub, "Гардероб").id);
      const asked = await prepare(client, input(target_ref));
      if (how === "lost") hub.loseNext(method);
      else hub.refuseNext(method, { code: -32000, message: "busy" });
      await callRaw(client, "apply_native_change", asked.next.arguments);
      await make(client, { operation: "room_delete", target_ref });
      const hall = await make(client, room("Холл"));
      assert.equal(roomRef(roomNamed(hub, "Холл").id), target_ref);
      const before = rooms(hub);
      for (const go of how === "lost" ? [apply, apply] : [apply, undo, apply]) {
        await go(client, asked);
        assert.deepEqual(rooms(hub), before, `${method} ${how}`);
      }
      await undo(client, hall);
    }
  }
});

test("a deletion half done does not go on into another room with the same name and number", async (t) => {
  const { hub, client } = await setup(t);
  const wardrobe = {
    operation: "room_create",
    target_ref: HOME_REF,
    name: "Гардероб",
  };
  await make(client, wardrobe);
  const { id } = roomNamed(hub, "Гардероб");
  const intoIt = await prepare(client, {
    ...deleteStudy,
    room_ref: roomRef(id),
  });
  hub.refuseNext("accessory.update", { code: -32000, message: "busy" });
  assert.equal((await apply(client, intoIt)).status, "uncertain");
  assert.equal(devicesIn(hub, ROOM.study).length, 1);
  await make(client, {
    operation: "room_delete",
    target_ref: roomRef(id),
    room_ref: roomRef(ROOM.kitchen),
  });
  await make(client, wardrobe);
  assert.equal(roomNamed(hub, "Гардероб").id, id);
  for (const _ of [1, 2]) {
    const stopped = await apply(client, intoIt);
    assert.equal(devicesIn(hub, id).length, 0);
    assert.equal(devicesIn(hub, ROOM.study).length, 1);
    assert.equal(stopped.next.tool, "restore_native_change");
  }
  const undone = await undo(client, intoIt);
  assert.equal(undone.status, "restored");
  assert.ok(undone.devices_left.every(({ room }) => room.name === "Кухня"));
  assert.ok(roomNamed(hub, "Кабинет"));
});

test("a number given to another room stops a change also when the old room is back, or its end was not seen", async (t) => {
  let loseReadAfterDeletion = false;
  const { hub, client } = await setup(t, undefined, {
    onRequest: ({ method }) => {
      if (method !== "room.delete" || !loseReadAfterDeletion) return;
      loseReadAfterDeletion = false;
      hub.loseNext("room.get");
    },
  });
  const room = (name) => ({
    operation: "room_create",
    target_ref: HOME_REF,
    name,
  });
  const created = await make(client, room("Гардероб"));
  const { id } = roomNamed(hub, "Гардероб");
  const target_ref = roomRef(id);

  // Back under another number.
  const device = await prepare(client, {
    operation: "virtual_device",
    target_ref: HOME_REF,
    room_ref: target_ref,
    name: "Режим",
    value: "Switch",
  });
  const deleted = await make(client, { operation: "room_delete", target_ref });
  const hall = await make(client, room("Холл"));
  assert.equal(roomNamed(hub, "Холл").id, id);
  await undo(client, deleted);
  for (const go of [apply, undo, apply]) await go(client, device);
  assert.equal(devicesIn(hub, id).length, 0);
  await undo(client, hall);

  // Its creation undone, and the read after that lost.
  await undo(client, created);
  const again = await make(client, room("Гардероб"));
  const ref = roomRef(roomNamed(hub, "Гардероб").id);
  const hiding = await prepare(client, {
    operation: "room_visible",
    target_ref: ref,
    value: false,
  });
  loseReadAfterDeletion = true;
  assert.equal((await undo(client, again)).status, "uncertain");
  const next = await make(client, room("Холл"));
  assert.equal(roomRef(roomNamed(hub, "Холл").id), ref);
  assert.equal((await apply(client, hiding)).status, "conflict");
  assert.equal(roomNamed(hub, "Холл").visible, true);
  await undo(client, next);

  // Deleted by the change itself, and made anew by the owner's word.
  await make(client, room("Гардероб"));
  const deletion = await prepare(client, {
    operation: "room_delete",
    target_ref: ref,
  });
  loseReadAfterDeletion = true;
  assert.equal((await apply(client, deletion)).status, "uncertain");
  await make(client, room("Гардероб"));
  assert.equal(roomRef(roomNamed(hub, "Гардероб").id), ref);
  for (const _ of [1, 2]) {
    assert.equal((await apply(client, deletion)).status, "conflict");
  }
  assert.ok(roomNamed(hub, "Гардероб"));
});

test("a deletion half done is undone after its other room came back, and never into another room", async (t) => {
  const { hub, client } = await setup(t);
  const half = async (room_ref, name = "Кабинет") => {
    const change = await prepare(client, {
      operation: "room_delete",
      target_ref: roomRef(roomNamed(hub, name).id),
      room_ref,
    });
    hub.refuseNext("accessory.update", { code: -32000, message: "busy" });
    assert.equal((await apply(client, change)).status, "uncertain");
    return change;
  };
  const room = (name) => ({
    operation: "room_create",
    target_ref: HOME_REF,
    name,
  });
  const before = rooms(hub);
  const wardrobe = await make(client, room("Гардероб"));
  const { id } = roomNamed(hub, "Гардероб");
  const intoIt = await half(roomRef(id));
  const away = await make(client, {
    operation: "room_delete",
    target_ref: roomRef(id),
    room_ref: roomRef(ROOM.kitchen),
  });
  const hall = await make(client, room("Холл"));
  await undo(client, away);
  assert.equal((await apply(client, intoIt)).status, "uncertain");
  assert.equal((await undo(client, intoIt)).status, "restored");
  await undo(client, hall);
  await undo(client, wardrobe);
  assert.deepEqual(rooms(hub), before);

  // The room itself deleted by another change, and one like it made.
  await make(client, room("Мастерская"));
  const workshop = () => roomNamed(hub, "Мастерская").id;
  const room_ref = roomRef(workshop());
  const devices = devicesIn(hub, ROOM.study).slice(0, 2);
  for (const first of [apply, undo]) {
    for (const { id: device } of devices) {
      await make(client, {
        operation: "accessory_placement",
        target_ref: accessoryRef(device),
        room_ref,
      });
    }
    const from = await half(roomRef(ROOM.kitchen), "Мастерская");
    await make(client, {
      operation: "room_delete",
      target_ref: room_ref,
      room_ref: roomRef(ROOM.bathroom),
    });
    await make(client, room("Мастерская"));
    assert.equal(roomRef(workshop()), room_ref);
    for (const go of [first, undo, apply, undo]) {
      assert.equal((await go(client, from)).status, "conflict");
      assert.equal(devicesIn(hub, workshop()).length, 0);
    }
  }
});

test("a deletion that only began stops no other change of the room", async (t) => {
  const { hub, client } = await setup(t);
  const busy = { code: -32000, message: "busy" };
  const begin = async (id) => {
    const deletion = await prepare(client, {
      ...deleteStudy,
      room_ref: roomRef(id),
    });
    hub.refuseNext("accessory.update", busy);
    assert.equal((await apply(client, deletion)).status, "uncertain");
    return deletion;
  };
  const begun = await begin(ROOM.bathroom);
  const hiding = await prepare(client, {
    operation: "room_visible",
    target_ref: roomRef(ROOM.study),
    value: false,
  });
  assert.equal((await undo(client, begun)).status, "restored");
  assert.equal((await apply(client, hiding)).status, "applied");

  const first = await begin(ROOM.bathroom);
  await begin(ROOM.kitchen);
  assert.equal((await apply(client, first)).status, "applied");
  assert.equal(roomNamed(hub, "Кабинет"), undefined);
});

test("the owner's own room with the name and number of a deleted one is not taken for it", async (t) => {
  const { hub, client } = await setup(t);
  const hall = { operation: "room_create", target_ref: HOME_REF, name: "Холл" };
  const created = await make(client, hall);
  const { id, order } = roomNamed(hub, "Холл");
  const deleted = await make(client, {
    operation: "room_delete",
    target_ref: roomRef(id),
  });
  hub.state.rooms.push({ id, name: "Холл", order, visible: true });
  const undone = await call(client, "restore_native_change", {
    change_refs: [created.change_ref, deleted.change_ref],
  });
  assert.equal(undone.status, "incomplete");
  assert.ok(roomNamed(hub, "Холл"));
  assert.deepEqual(
    undone.results.map(({ operation, status, reason }) => [
      operation,
      status,
      reason,
    ]),
    [
      ["room_delete", "skipped", "room_name_in_use"],
      ["room_create", "skipped", "later_change"],
    ],
  );
});

test("a room the owner has shown again stays shown when the undo goes on", async (t) => {
  const { hub, client } = await setup(t, (fixture) => {
    fixture.rooms.find(({ id }) => id === ROOM.study).visible = false;
  });
  const applied = await make(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  hub.refuseNext("room.orders", { code: -32000, message: "busy" });
  const partly = await undo(client, applied);
  assert.equal(partly.status, "uncertain");
  assert.deepEqual(partly.settings_not_restored, ["order"]);
  roomNamed(hub, "Кабинет").visible = true;
  assert.equal((await undo(client, applied)).status, "restored");
  assert.equal(roomNamed(hub, "Кабинет").visible, true);
  assert.equal(names(hub).indexOf("Кабинет"), 6);
});

test("an undo in which the hub refused to hide the room again is finished by the same call", async (t) => {
  const { hub, client } = await setup(t, (fixture) => {
    fixture.rooms.find(({ id }) => id === ROOM.study).visible = false;
  });
  const before = rooms(hub);
  const applied = await make(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  hub.refuseNext("room.update", { code: -32000, message: "busy" });
  const partly = await undo(client, applied);
  assert.equal(partly.status, "uncertain");
  assert.deepEqual(partly.settings_not_restored, ["visible"]);
  assert.equal(partly.next.tool, "restore_native_change");
  assert.equal((await undo(client, applied)).status, "restored");
  assert.deepEqual(rooms(hub), before);
});

test("a device the owner moved while the server was down stays where they put it", async (t) => {
  let crash;
  const { hub, client, connect } = await setup(
    t,
    (fixture) => {
      const [, ...rest] = fixture.accessories.filter(
        ({ roomId }) => roomId === ROOM.study,
      );
      for (const device of rest) device.roomId = ROOM.living;
    },
    { onRequest: ({ method }) => method === "room.delete" && crash?.() },
  );
  const [device] = devicesIn(hub, ROOM.study);
  const prepared = await prepare(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  crash = () => process.kill(client.transport.pid, "SIGKILL");
  await assert.rejects(apply(client, prepared));
  crash = undefined;
  device.roomId = ROOM.kitchen;
  const again = await connect();
  const done = await apply(again, prepared);
  assert.equal(done.status, "applied", JSON.stringify(done));
  assert.equal(roomNamed(hub, "Кабинет"), undefined);
  assert.equal(device.roomId, ROOM.kitchen);
  assert.equal(done.devices[0].room.name, "Кухня");
  const undone = await undo(again, prepared);
  assert.equal(undone.status, "restored");
  assert.equal(undone.devices_left[0].reason, "changed_since");
  assert.equal(device.roomId, ROOM.kitchen);
});

test("a room that was to take the devices and is gone stops the deletion", async (t) => {
  const { hub, client } = await setup(t);
  const prepared = await prepare(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.balcony),
  });
  hub.state.rooms = hub.state.rooms.filter(({ id }) => id !== ROOM.balcony);
  const stopped = await apply(client, prepared);
  assert.equal(stopped.status, "conflict");
  assert.equal(stopped.conflict_reason, "destination_room_missing");
  assert.deepEqual(hub.writes(), []);
});

test("an applied deletion read later says where the devices are now", async (t) => {
  const { hub, client } = await setup(t);
  const [device] = devicesIn(hub, ROOM.study);
  const applied = await make(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  device.roomId = ROOM.kitchen;
  const read = await call(client, "get_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(read.status, "applied");
  assert.equal(
    read.devices.find(({ ref }) => ref === accessoryRef(device.id)).room.name,
    "Кухня",
  );
});

test("the visibility the owner gave the room before it was deleted is the one that comes back", async (t) => {
  const { hub, client } = await setup(t);
  const prepared = await prepare(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  roomNamed(hub, "Кабинет").visible = false;
  assert.equal((await apply(client, prepared)).status, "applied");
  assert.equal((await undo(client, prepared)).status, "restored");
  assert.equal(roomNamed(hub, "Кабинет").visible, false);
});

test("undoing an order leaves no two rooms in one place", async (t) => {
  const { hub, client } = await setup(t);
  await make(client, { ...deleteStudy, room_ref: roomRef(ROOM.bathroom) });
  const order = await make(client, {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.kitchen)],
  });
  await make(client, {
    operation: "room_create",
    target_ref: HOME_REF,
    name: "Холл",
  });
  assert.equal((await undo(client, order)).status, "restored");
  const orders = hub.state.rooms.map((room) => room.order);
  assert.equal(new Set(orders).size, orders.length, orders.join());
  assert.deepEqual(names(hub), [
    "Прихожая",
    "Коридор",
    "Гостиная",
    "Кухня",
    "Спальня",
    "Детская спальня",
    "Ванная",
    "Балкон",
    "Холл",
  ]);
});

test("undoing an order keeps the order of the rooms made since", async (t) => {
  const { hub, client } = await setup(t);
  await make(client, { ...deleteStudy, room_ref: roomRef(ROOM.bathroom) });
  const order = await make(client, {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.kitchen)],
  });
  for (const name of ["Холл", "Лоджия"]) {
    await make(client, {
      operation: "room_create",
      target_ref: HOME_REF,
      name,
    });
  }
  assert.equal((await undo(client, order)).status, "restored");
  assert.deepEqual(names(hub).slice(-3), ["Балкон", "Холл", "Лоджия"]);
  const orders = hub.state.rooms.map((room) => room.order);
  assert.equal(new Set(orders).size, orders.length, orders.join());
});

test("two deletions, one into the other, come back whole after the hub refused", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const refs = [];
  for (const [from, to] of [
    [ROOM.study, ROOM.bathroom],
    [ROOM.bathroom, ROOM.kitchen],
  ]) {
    const { change_ref } = await make(client, {
      operation: "room_delete",
      target_ref: roomRef(from),
      room_ref: roomRef(to),
    });
    refs.push(change_ref);
  }
  hub.refuseNext("room.create", { code: -32000, message: "busy" });
  const all = { change_refs: refs };
  const partly = await call(client, "restore_native_change", all);
  assert.equal(partly.status, "incomplete");
  const whole = await call(client, "restore_native_change", all);
  assert.equal(whole.status, "ok", JSON.stringify(whole));
  assert.deepEqual(rooms(hub), before);
});

test("a request that moved the devices, then deleted the room is undone as a whole", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const reason = "Кабинета больше нет, всё в ванную";
  const refs = [];
  const step = async (input) =>
    refs.push((await make(client, { reason, ...input })).change_ref);
  await step({
    operation: "room_name",
    target_ref: roomRef(ROOM.study),
    value: "Мастерская",
  });
  await step({
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.study)],
  });
  for (const { id } of devicesIn(hub, ROOM.study)) {
    await step({
      operation: "accessory_placement",
      target_ref: accessoryRef(id),
      room_ref: roomRef(ROOM.bathroom),
    });
  }
  await step({ ...deleteStudy });
  const undone = await call(client, "restore_native_change", {
    change_refs: refs,
  });
  assert.equal(undone.status, "ok", JSON.stringify(undone));
  assert.deepEqual(rooms(hub), before);
});

test("undo of a whole request goes on after the hub refused to make the room again", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const created = await make(client, {
    operation: "room_create",
    target_ref: HOME_REF,
    name: "Мастерская",
  });
  const workshop = roomRef(roomNamed(hub, "Мастерская").id);
  const order = await make(client, {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.study), workshop],
  });
  const refs = [created.change_ref, order.change_ref];
  for (const target_ref of [workshop, roomRef(ROOM.study)]) {
    refs.push(
      (
        await make(client, {
          operation: "room_delete",
          target_ref,
          ...(target_ref === workshop
            ? {}
            : { room_ref: roomRef(ROOM.bathroom) }),
        })
      ).change_ref,
    );
  }
  hub.refuseNext("room.create", { code: -32000, message: "busy" });
  const all = { change_refs: refs };
  const partly = await call(client, "restore_native_change", all);
  assert.equal(partly.status, "incomplete");
  const whole = await call(client, "restore_native_change", all);
  assert.equal(whole.status, "ok", JSON.stringify(whole));
  assert.deepEqual(rooms(hub), before);
});

test("a device is not taken back to another room that got the number of the deleted one", async (t) => {
  const { hub, client } = await setup(t);
  const [device] = devicesIn(hub, ROOM.study);
  await make(client, {
    operation: "room_create",
    target_ref: HOME_REF,
    name: "Мастерская",
  });
  const workshop = roomNamed(hub, "Мастерская").id;
  device.roomId = workshop;
  const moved = await make(client, {
    operation: "accessory_placement",
    target_ref: accessoryRef(device.id),
    room_ref: roomRef(ROOM.kitchen),
  });
  const deleted = await make(client, {
    operation: "room_delete",
    target_ref: roomRef(workshop),
  });
  await make(client, {
    operation: "room_create",
    target_ref: HOME_REF,
    name: "Холл",
  });
  assert.equal(roomNamed(hub, "Холл").id, workshop);
  const read = await call(client, "get_native_change", {
    change_ref: deleted.change_ref,
  });
  assert.equal(read.status, "applied");

  const refused = await undo(client, moved);
  assert.equal(refused.status, "conflict");
  assert.equal(refused.conflict_reason, "later_owned_change");
  assert.equal(device.roomId, ROOM.kitchen);

  assert.equal((await undo(client, deleted)).status, "restored");
  assert.equal((await undo(client, moved)).status, "restored");
  assert.equal(device.roomId, roomNamed(hub, "Мастерская").id);
});

test("undo of a whole request says it left a device the owner has moved", async (t) => {
  const { hub, client } = await setup(t);
  const [device] = devicesIn(hub, ROOM.study);
  const applied = await make(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  device.roomId = ROOM.kitchen;
  const undone = await call(client, "restore_native_change", {
    change_refs: [applied.change_ref],
  });
  assert.equal(undone.status, "incomplete");
  assert.equal(undone.results[0].devices_left.length, 1);
});

test("a move out of a room that the agent has deleted since names the deletion to undo first", async (t) => {
  const { hub, client } = await setup(t);
  const [device] = devicesIn(hub, ROOM.study);
  const moved = await make(client, {
    operation: "accessory_placement",
    target_ref: accessoryRef(device.id),
    room_ref: roomRef(ROOM.kitchen),
  });
  const deleted = await make(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  const early = await undo(client, moved);
  assert.equal(early.status, "conflict");
  assert.equal(early.conflict_reason, "later_owned_change");
  assert.equal(early.restore_first_change_ref, deleted.change_ref);
});

test("a room the agent created is still deleted by undo after it was moved in the order or hidden", async (t) => {
  const { hub, client } = await setup(t);
  const created = await make(client, {
    operation: "room_create",
    target_ref: HOME_REF,
    name: "Мастерская",
  });
  const room = roomNamed(hub, "Мастерская");
  await make(client, {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(room.id)],
  });
  room.visible = false;
  assert.equal(
    (
      await call(client, "get_native_change", {
        change_ref: created.change_ref,
      })
    ).status,
    "applied",
  );
  assert.equal((await undo(client, created)).status, "restored");
  assert.equal(roomNamed(hub, "Мастерская"), undefined);
});

test("a saved point of the home takes back a hidden and a deleted room", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const point = await call(client, "configuration_point", {
    scope: "home",
    note: "До комнат",
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  await make(client, { ...deleteStudy, room_ref: roomRef(ROOM.bathroom) });
  roomNamed(hub, "Кухня").visible = false;
  const { restore_plan: plan } = await call(client, "configuration_point", {
    point_ref: point.point_ref,
    compare: true,
    plan_restore: true,
    max_bytes: 32_768,
  });
  assert.deepEqual(plan.not_restorable, []);
  for (const { tool, arguments: args } of plan.undo_agent_changes) {
    assert.equal((await call(client, tool, args)).status, "ok");
  }
  for (const { arguments: args } of plan.reapply_from_point) {
    await make(client, args);
  }
  assert.deepEqual(rooms(hub), before);
});

test("a saved point takes back a room renamed and hidden before it was deleted", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const point = await call(client, "configuration_point", {
    scope: "home",
    note: "До комнат",
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const target_ref = roomRef(ROOM.study);
  await make(client, { operation: "room_name", target_ref, value: "Офис" });
  await make(client, { operation: "room_visible", target_ref, value: false });
  await make(client, { ...deleteStudy, room_ref: roomRef(ROOM.bathroom) });
  const read = await call(client, "configuration_point", {
    point_ref: point.point_ref,
    compare: true,
    plan_restore: true,
    max_bytes: 32_768,
  });
  assert.ok(read.comparison.excluded_categories.includes("room_order"));
  assert.deepEqual(read.restore_plan.not_restorable, []);
  for (const { tool, arguments: args } of read.restore_plan
    .undo_agent_changes) {
    assert.equal((await call(client, tool, args)).status, "ok");
  }
  assert.deepEqual(rooms(hub), before);
});

test("a saved point takes back a device moved on after its room was deleted", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const [device] = devicesIn(hub, ROOM.study);
  const point = await savePoint(client);
  await make(client, { ...deleteStudy, room_ref: roomRef(ROOM.bathroom) });
  await make(client, {
    operation: "accessory_placement",
    target_ref: accessoryRef(device.id),
    room_ref: roomRef(ROOM.kitchen),
  });
  await returnToPoint(client, point);
  assert.deepEqual(rooms(hub), before);
});

test("a saved point tells a room from another that got its number", async (t) => {
  const { hub, client } = await setup(t);
  const create = { operation: "room_create", target_ref: HOME_REF };
  await make(client, { ...create, name: "Гардероб" });
  const before = rooms(hub);
  const point = await savePoint(client);
  const { id } = roomNamed(hub, "Гардероб");
  await make(client, { operation: "room_delete", target_ref: roomRef(id) });
  await make(client, { ...create, name: "Холл" });
  assert.equal(roomNamed(hub, "Холл").id, id);
  await returnToPoint(client, point);
  assert.deepEqual(rooms(hub), before);
});

test("a saved point takes back a device that came into the room before it was deleted", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const [device, other] = devicesIn(hub, ROOM.bathroom);
  const point = await savePoint(client);
  for (const { id } of [device, other].filter(Boolean)) {
    await make(client, {
      operation: "accessory_placement",
      target_ref: accessoryRef(id),
      room_ref: roomRef(ROOM.study),
    });
  }
  // The device is again where the point has it, until the room comes back.
  await make(client, { ...deleteStudy, room_ref: roomRef(ROOM.bathroom) });
  await returnToPoint(client, point);
  assert.deepEqual(rooms(hub), before);
});

test("a saved point knows a deleted room that came back under another number", async (t) => {
  const { hub, client } = await setup(t);
  const create = { operation: "room_create", target_ref: HOME_REF };
  await make(client, { ...create, name: "Мастерская" });
  const { id } = roomNamed(hub, "Мастерская");
  const [device] = devicesIn(hub, ROOM.study);
  await make(client, {
    operation: "accessory_placement",
    target_ref: accessoryRef(device.id),
    room_ref: roomRef(id),
  });
  const before = rooms(hub);
  const point = await savePoint(client);
  const ofDevice = await call(client, "configuration_point", {
    entity_refs: [accessoryRef(device.id)],
    note: "До комнат",
  });
  const deleted = await make(client, {
    operation: "room_delete",
    target_ref: roomRef(id),
    room_ref: roomRef(ROOM.bathroom),
  });
  const wardrobe = await make(client, { ...create, name: "Гардероб" });
  assert.equal(roomNamed(hub, "Гардероб").id, id);
  assert.equal((await undo(client, deleted)).status, "restored");
  assert.notEqual(roomNamed(hub, "Мастерская").id, id);

  const { comparison } = await call(client, "configuration_point", {
    point_ref: ofDevice.point_ref,
    compare: true,
    plan_restore: true,
  });
  assert.equal(comparison.entities[0].status, "unchanged");
  assert.equal(device.roomId, roomNamed(hub, "Мастерская").id);

  const plan = await returnToPoint(client, point);
  assert.deepEqual(
    plan.undo_agent_changes.flatMap(({ arguments: args }) => args.change_refs),
    [wardrobe.change_ref],
  );
  assert.deepEqual(
    names(hub),
    before.map(({ name }) => name),
  );
  assert.deepEqual(
    rooms(hub).map(({ devices }) => devices),
    before.map(({ devices }) => devices),
  );
});

test("a saved point takes back a room replaced by a new one", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const point = await savePoint(client);
  await make(client, {
    operation: "room_create",
    target_ref: HOME_REF,
    name: "Офис",
  });
  await make(client, {
    ...deleteStudy,
    room_ref: roomRef(roomNamed(hub, "Офис").id),
  });
  await returnToPoint(client, point);
  assert.deepEqual(rooms(hub), before);
});

test("a saved point takes back a deleted room though the owner has moved a device since", async (t) => {
  const { hub, client } = await setup(t);
  const [device, ...others] = devicesIn(hub, ROOM.study);
  const { point_ref } = await savePoint(client);
  await make(client, { ...deleteStudy, room_ref: roomRef(ROOM.bathroom) });
  device.roomId = ROOM.kitchen;
  const { restore_plan: plan } = await call(client, "configuration_point", {
    point_ref,
    compare: true,
    plan_restore: true,
    max_bytes: 32_768,
  });
  assert.deepEqual(
    plan.not_restorable.map(({ entity_ref: ref, field }) => [ref, field]),
    [[accessoryRef(device.id), "room_ref"]],
  );
  for (const { tool, arguments: args } of plan.undo_agent_changes) {
    await call(client, tool, args);
  }
  const { id } = roomNamed(hub, "Кабинет");
  assert.ok(others.every(({ roomId }) => roomId === id));
  assert.equal(device.roomId, ROOM.kitchen);
});

test("a saved point takes back a virtual device deleted before its room", async (t) => {
  const { hub, client, mode, removeMode } = await setupWithMode(t);
  const before = rooms(hub);
  const point = await savePoint(client);
  await removeMode();
  await make(client, { ...deleteStudy, room_ref: roomRef(ROOM.bathroom) });
  await returnToPoint(client, point);
  assert.deepEqual(rooms(hub), before);
  assert.equal(mode().roomId, roomNamed(hub, "Кабинет").id);
});

test("a saved point tells of a virtual device that does not come back to its room", async (t) => {
  const { hub, client, mode, removeMode } = await setupWithMode(t);
  const ref = accessoryRef(mode().id);
  const { point_ref } = await savePoint(client);
  await make(client, { ...deleteStudy, room_ref: roomRef(ROOM.bathroom) });
  await removeMode();
  const { restore_plan: plan } = await call(client, "configuration_point", {
    point_ref,
    compare: true,
    plan_restore: true,
    max_bytes: 65_536,
  });
  assert.deepEqual(
    plan.not_restorable.map(({ entity_ref: of, field }) => [of, field]),
    [[ref, "room_ref"]],
  );
  for (const { tool, arguments: args } of plan.undo_agent_changes) {
    await call(client, tool, args);
  }
  assert.ok(roomNamed(hub, "Кабинет"));
  assert.equal(mode().roomId, ROOM.bathroom);
});

// A virtual switch in the study, and one more, which keeps its number taken.
async function setupWithMode(t) {
  const { hub, client } = await setup(t);
  for (const [name, room] of [
    ["Режим работы", ROOM.study],
    ["Режим сна", ROOM.bedroom],
  ]) {
    await make(client, {
      operation: "virtual_device",
      target_ref: HOME_REF,
      room_ref: roomRef(room),
      name,
      value: "Switch",
    });
  }
  const mode = () =>
    hub.state.accessories.find(({ name }) => name === "Режим работы");
  const removeMode = () =>
    make(client, {
      operation: "virtual_device_delete",
      target_ref: accessoryRef(mode().id),
    });
  return { hub, client, mode, removeMode };
}

test("a light group is undone after its deleted room came back under another number", async (t) => {
  const { hub, client } = await setup(t);
  const before = rooms(hub);
  const lamps = hub.state.accessories.flatMap(({ id, services }) =>
    services
      .filter(({ type }) => type === "Lightbulb")
      .map(({ sId }) => `${accessoryRef(id)}/service/${sId}`),
  );
  const group = await make(client, {
    operation: "virtual_light_group",
    target_ref: HOME_REF,
    room_ref: roomRef(ROOM.study),
    name: "Две лампы",
    member_service_refs: lamps.slice(0, 2),
  });
  const deleted = await make(client, {
    ...deleteStudy,
    room_ref: roomRef(ROOM.bathroom),
  });
  assert.equal((await undo(client, deleted)).status, "restored");
  const undone = await undo(client, group);
  assert.equal(undone.status, "restored", JSON.stringify(undone));
  assert.deepEqual(rooms(hub), before);
});

async function savePoint(client) {
  const point = await call(client, "configuration_point", {
    scope: "home",
    note: "До комнат",
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  return point;
}

// Follows the plan of return, which must hold all there is to do.
async function returnToPoint(client, { point_ref }) {
  const { restore_plan: plan } = await call(client, "configuration_point", {
    point_ref,
    compare: true,
    plan_restore: true,
    max_bytes: 65_536,
  });
  assert.deepEqual(plan.not_restorable, []);
  assert.deepEqual(plan.reapply_from_point, []);
  for (const { tool, arguments: args } of plan.undo_agent_changes) {
    const undone = await call(client, tool, args);
    assert.equal(undone.status, "ok", JSON.stringify(undone));
  }
  return plan;
}

test("history names what was done to which room", async (t) => {
  const { client } = await setup(t);
  await make(client, { ...deleteStudy, room_ref: roomRef(ROOM.bathroom) });
  await make(client, {
    operation: "room_order",
    target_ref: HOME_REF,
    room_refs: [roomRef(ROOM.kitchen)],
  });
  const { changes } = await call(client, "get_native_change", {
    entity_ref: roomRef(ROOM.study),
  });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].name, "Кабинет");
  assert.equal(changes[0].restore_supported, true);
  const all = await call(client, "get_native_change", {});
  assert.deepEqual(
    all.changes.map(({ operation }) => operation),
    ["room_order", "room_delete"],
  );
});

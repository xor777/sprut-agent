import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  GROUP,
  GROUP_CHARACTERISTICS,
  LAMP_CHARACTERISTICS,
  NEW_LAMP,
} from "./fixtures/homes/kitchen-chandelier.mjs";
import {
  loadHomeFixture,
  startSimulatedHub,
} from "./support/simulated-hub.mjs";

// «Включи люстру»: what a command's answer says is what the home shows. A
// lamp group shows its last changed lamp, and the hub passes a value the
// group already shows to no lamp (2026-12-22-live-outcomes); a device that is
// offline shows its last known value.
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const homeRef = "spruthub://hub/sim-apartment-01";
const lampOn = (aId) =>
  `${homeRef}/accessory/${aId}/service/13/characteristic/${LAMP_CHARACTERISTICS.On}`;
const groupOf = (type) =>
  `${homeRef}/accessory/${GROUP.aId}/service/${GROUP.sId}/characteristic/${GROUP_CHARACTERISTICS[type]}`;
const GROUP_ON = groupOf("On");
const LAMPS = [41, 42, 43];

function fixtureCharacteristic(fixture, aId, type) {
  return fixture.accessories
    .find(({ id }) => id === aId)
    .services.find(({ sId }) => sId === 13)
    .characteristics.find((entry) => entry.type === type);
}

// The chandelier's lamps by accessory id: on or off, and which are offline.
function chandelier({ group, on = [], offline = [] }) {
  return (fixture) => {
    fixtureCharacteristic(fixture, GROUP.aId, "On").value = group;
    for (const aId of LAMPS) {
      fixtureCharacteristic(fixture, aId, "On").value = on.includes(aId);
      fixture.accessories.find(({ id }) => id === aId).online =
        !offline.includes(aId);
    }
    return fixture;
  };
}

async function setup(t, patch = (fixture) => fixture, hubOptions = {}) {
  const hub = await startSimulatedHub(
    patch(await loadHomeFixture("kitchen-chandelier")),
    hubOptions,
  );
  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "sprut-agent-outcomes-"),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/server.mjs"],
    cwd: projectRoot,
    env: {
      PATH: process.env.PATH,
      ...hub.connectionEnv(),
      SPRUTHUB_TIMEOUT_MS: "2000",
      SPRUT_AGENT_STATE_DIR: stateDirectory,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "outcomes-test", version: "1.0.0" });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
    await hub.close();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  return { hub, client };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return result.structuredContent;
}

function send(client, commands) {
  return call(client, "send_device_commands", {
    home_ref: homeRef,
    commands: commands.map(([target_ref, value]) => ({ target_ref, value })),
    reason: "Включить свет",
  });
}

async function change(client, args) {
  const prepared = await call(client, "prepare_native_change", {
    reason: "Просьба владельца",
    ...args,
  });
  assert.equal(prepared.status, "prepared", JSON.stringify(prepared));
  return call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
}

function shown(hub, aId, cId) {
  const { control } = hub.state.accessories
    .find(({ id }) => id === aId)
    .services.flatMap(({ characteristics }) => characteristics)
    .find((entry) => entry.cId === cId);
  return Object.values(control.value)[0];
}

const lampsOn = (hub, lamps = LAMPS) =>
  lamps.map((aId) => shown(hub, aId, LAMP_CHARACTERISTICS.On));

function valueWrites(hub) {
  return hub.requests
    .filter(
      ({ method, params }) =>
        method === "characteristic.update" &&
        params.characteristic.update.control,
    )
    .map(({ params }) => params.characteristic.update.aId);
}

for (const [asked, state] of [
  [true, { group: true, on: [41] }],
  [false, { group: false, on: [42, 43] }],
]) {
  test(`«${asked ? "включи" : "выключи"} люстру» reaches every lamp when the group already shows it, and undo puts them back`, async (t) => {
    const { hub, client } = await setup(t, chandelier(state));
    const before = lampsOn(hub);

    const sent = await send(client, [[GROUP_ON, asked]]);
    assert.deepEqual(lampsOn(hub), [asked, asked, asked]);
    assert.equal(sent.status, "ok");
    const [group] = sent.results;
    assert.equal(group.status, "applied");
    assert.equal(group.lamp_group.lamps, 3);
    assert.equal(group.lamp_group.confirmed, 3);

    const restored = await call(client, "restore_native_change", {
      change_ref: sent.group_ref,
    });
    assert.equal(restored.status, "ok", JSON.stringify(restored));
    assert.deepEqual(lampsOn(hub), before);
  });
}

test("a group whose lamps follow gets one write and no direct ones", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: false }));
  const sent = await send(client, [[GROUP_ON, true]]);
  assert.equal(sent.status, "ok");
  assert.deepEqual(lampsOn(hub), [true, true, true]);
  assert.deepEqual(valueWrites(hub), [GROUP.aId]);
});

test("a lamp that missed the group's command gets it directly, and undo is complete", async (t) => {
  let hub;
  let missed = false;
  const started = await setup(t, chandelier({ group: false }), {
    onRequest: ({ method, params }) => {
      if (missed || method !== "accessory.get") return;
      if (params.accessory.get.id !== 42 || valueWrites(hub).length === 0) {
        return;
      }
      missed = true;
      hub.state.accessories
        .find(({ id }) => id === 42)
        .services.find(({ sId }) => sId === 13)
        .characteristics.find(
          ({ cId }) => cId === LAMP_CHARACTERISTICS.On,
        ).control.value = { boolValue: false };
    },
  });
  hub = started.hub;
  const sent = await send(started.client, [[GROUP_ON, true]]);
  assert.equal(missed, true);
  assert.equal(sent.status, "ok", JSON.stringify(sent));
  assert.deepEqual(valueWrites(hub), [GROUP.aId, 42]);
  assert.deepEqual(lampsOn(hub), [true, true, true]);

  const restored = await call(started.client, "restore_native_change", {
    change_ref: sent.group_ref,
  });
  assert.equal(restored.status, "ok", JSON.stringify(restored));
  assert.deepEqual(lampsOn(hub), [false, false, false]);
});

test("a lamp given its own command in the call is left to it", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: true, on: [41] }));
  const sent = await send(client, [
    [GROUP_ON, true],
    [lampOn(42), false],
  ]);
  assert.deepEqual(lampsOn(hub), [true, false, true]);
  assert.equal(valueWrites(hub).filter((aId) => aId === 42).length, 1);
  assert.equal(sent.results[1].status, "applied");
});

test("the group's lamps are the ones linked now, not those it was created with", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: false }));
  const lampRef = (aId) => `${homeRef}/accessory/${aId}/service/13`;
  const created = await change(client, {
    operation: "virtual_light_group",
    target_ref: homeRef,
    room_ref: `${homeRef}/room/4`,
    name: "Две лампы",
    member_service_refs: [41, 42].map(lampRef),
  });
  assert.equal(created.status, "applied");
  const on = created.characteristics.find(({ type }) => type === "On").ref;
  await change(client, {
    operation: "virtual_light_group",
    target_ref: on.replace(/\/characteristic\/\d+$/, ""),
    member_service_refs: [41, NEW_LAMP].map(lampRef),
  });

  const sent = await send(client, [[on, true]]);
  assert.equal(sent.status, "ok", JSON.stringify(sent));
  assert.deepEqual(lampsOn(hub, [41, 42, NEW_LAMP]), [true, false, true]);
});

test("an offline lamp of a group is named, not reported as switched", async (t) => {
  const { client } = await setup(
    t,
    chandelier({ group: false, offline: [43] }),
  );
  const sent = await send(client, [[GROUP_ON, true]]);
  assert.equal(sent.status, "incomplete");
  const [group] = sent.results;
  assert.equal(group.status, "uncertain");
  assert.equal(group.lamp_group.confirmed, 2);
  assert.deepEqual(
    group.lamp_group.unconfirmed.map(({ name, device_offline }) => ({
      name,
      device_offline,
    })),
    [{ name: "Лампа люстры 3 / Свет", device_offline: true }],
  );

  // The dead lamp does not keep the rest from being put back.
  const restored = await call(client, "restore_native_change", {
    change_ref: sent.group_ref,
  });
  assert.equal(restored.status, "ok", JSON.stringify(restored));
});

test("a group's brightness says which lamps did not take it and writes to none", async (t) => {
  const { hub, client } = await setup(t, (fixture) => {
    chandelier({ group: true, on: LAMPS })(fixture);
    fixtureCharacteristic(fixture, 42, "Brightness").value = 20;
    return fixture;
  });
  const sent = await send(client, [[groupOf("Brightness"), 80]]);
  assert.equal(sent.status, "incomplete");
  assert.deepEqual(
    sent.results[0].lamp_group.unconfirmed.map(({ name, observed_value }) => [
      name,
      observed_value,
    ]),
    [["Лампа люстры 2 / Свет", 20]],
  );
  assert.deepEqual(valueWrites(hub), [GROUP.aId]);
});

test("a single prepared command to a group names the lamps left out and offers the call that reaches them", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: true, on: [41] }));
  const applied = await change(client, {
    operation: "characteristic_value",
    target_ref: GROUP_ON,
    value: true,
  });
  assert.equal(applied.status, "uncertain");
  assert.equal(applied.conflict_reason, "group_members_not_converged");
  assert.equal(applied.lamp_group.unconfirmed.length, 2);
  assert.deepEqual(valueWrites(hub), [GROUP.aId]);

  assert.equal(applied.next.tool, "send_device_commands");
  const sent = await call(client, applied.next.tool, applied.next.arguments);
  assert.equal(sent.status, "ok");
  assert.deepEqual(lampsOn(hub), [true, true, true]);

  const later = await call(client, "get_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(later.status, "applied");
});

test("a command to an offline device is sent and not reported as done", async (t) => {
  const { hub, client } = await setup(
    t,
    chandelier({ group: true, on: LAMPS, offline: [42] }),
  );
  const sent = await send(client, [[lampOn(42), false]]);
  assert.deepEqual(valueWrites(hub), [42]);
  assert.equal(sent.status, "incomplete");
  assert.equal(sent.results[0].status, "uncertain");
  assert.equal(sent.results[0].warning.code, "device_offline");

  const applied = await change(client, {
    operation: "characteristic_value",
    target_ref: lampOn(42),
    value: false,
  });
  assert.equal(applied.status, "uncertain");
  assert.equal(applied.conflict_reason, "device_offline");

  hub.state.accessories.find(({ id }) => id === 42).online = true;
  const later = await call(client, "get_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(later.status, "applied");
});

test("an offline thermostat already showing the asked setpoint is marked offline", async (t) => {
  let target;
  const { hub, client } = await setup(t, (fixture) => {
    for (const accessory of fixture.accessories) {
      for (const service of accessory.services) {
        const setpoint = service.characteristics.find(
          ({ type }) => type === "TargetTemperature",
        );
        if (!setpoint || target) continue;
        accessory.online = false;
        target = {
          ref: `${homeRef}/accessory/${accessory.id}/service/${service.sId}/characteristic/${setpoint.cId}`,
          value: setpoint.value,
        };
      }
    }
    return fixture;
  });
  const sent = await send(client, [[target.ref, target.value]]);
  assert.equal(sent.status, "incomplete");
  assert.equal(sent.results[0].status, "uncertain");
  assert.equal(sent.results[0].sent, false);
  assert.equal(sent.results[0].warning.code, "device_offline");
  const prepared = await call(client, "prepare_native_change", {
    operation: "characteristic_value",
    target_ref: target.ref,
    value: target.value,
    reason: "Та же уставка",
  });
  assert.equal(prepared.status, "already_desired");
  assert.equal(prepared.warnings[0].code, "device_offline");
  assert.deepEqual(valueWrites(hub), []);
});

const LAMP = `${homeRef}/accessory/${NEW_LAMP}`;
const nameOf = (hub, aId) =>
  hub.state.accessories.find(({ id }) => id === aId).name;
const tileOf = (hub, aId) =>
  hub.state.accessories
    .find(({ id }) => id === aId)
    .services.find(({ sId }) => sId === 13).name;

test("renaming a device whose tile kept the old name offers to rename the tile", async (t) => {
  const { hub, client } = await setup(t, (fixture) => {
    const lamp = fixture.accessories.find(({ id }) => id === NEW_LAMP);
    lamp.services[0].name = lamp.name;
    return fixture;
  });
  const renamed = await change(client, {
    operation: "accessory_placement",
    target_ref: LAMP,
    name: "Бра у окна",
  });
  assert.equal(renamed.status, "applied");
  assert.deepEqual(
    renamed.tiles.map(({ name }) => name),
    ["Лампочка"],
  );
  assert.equal(renamed.next.arguments.operation, "service_name");
  const { reason: _reason, ...tile } = renamed.next.arguments;
  assert.equal((await change(client, tile)).status, "applied");
  assert.equal(nameOf(hub, NEW_LAMP), "Бра у окна");
  assert.equal(tileOf(hub, NEW_LAMP), "Бра у окна");
});

test("renaming a device whose tile has its own name only names the tile", async (t) => {
  const { client } = await setup(t);
  const renamed = await change(client, {
    operation: "accessory_placement",
    target_ref: LAMP,
    name: "Бра у окна",
  });
  assert.deepEqual(
    renamed.tiles.map(({ name }) => name),
    ["Свет"],
  );
  assert.equal(renamed.next, undefined);
});

const ASKED = "Свет (кухня), №1!";
const STORED = "Свет кухня 1";
for (const [operation, args, read] of [
  ["service_name", { target_ref: `${LAMP}/service/13`, value: ASKED }, tileOf],
  [
    "room_name",
    { target_ref: `${homeRef}/room/4`, value: ASKED },
    (hub) => hub.state.rooms.find(({ id }) => id === 4).name,
  ],
  ["accessory_placement", { target_ref: LAMP, name: ASKED }, nameOf],
]) {
  test(`${operation}: the name the hub cleaned is the result, is told, and is undone`, async (t) => {
    const { hub, client } = await setup(t);
    const before = read(hub, NEW_LAMP);
    const applied = await change(client, { operation, ...args });
    assert.equal(read(hub, NEW_LAMP), STORED);
    assert.equal(applied.status, "applied");
    assert.deepEqual(applied.hub_normalized_name, {
      requested: ASKED,
      stored: STORED,
    });
    const restored = await call(client, "restore_native_change", {
      change_ref: applied.change_ref,
    });
    assert.equal(restored.status, "restored");
    assert.equal(read(hub, NEW_LAMP), before);
  });
}

test("a cleaned name read after a lost answer is the result too", async (t) => {
  const { hub, client } = await setup(t, undefined, {
    faults: { droppedReply: [{ method: "accessory.update" }] },
  });
  const applied = await change(client, {
    operation: "accessory_placement",
    target_ref: LAMP,
    name: ASKED,
  });
  assert.equal(applied.status, "applied");
  assert.equal(applied.hub_normalized_name.stored, STORED);
  assert.equal(nameOf(hub, NEW_LAMP), STORED);
});

test("room_create tells the name the hub kept, and undo deletes the room", async (t) => {
  const { hub, client } = await setup(t);
  const rooms = hub.state.rooms.length;
  const applied = await change(client, {
    operation: "room_create",
    target_ref: homeRef,
    name: ASKED,
  });
  assert.equal(applied.status, "applied");
  assert.deepEqual(applied.hub_normalized_name, {
    requested: ASKED,
    stored: STORED,
  });
  const restored = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(restored.status, "restored");
  assert.equal(hub.state.rooms.length, rooms);
});

test("a name of punctuation alone is refused before any write", async (t) => {
  const { hub, client } = await setup(t);
  for (const args of [
    {
      operation: "service_name",
      target_ref: `${LAMP}/service/13`,
      value: "№!",
    },
    {
      operation: "room_name",
      target_ref: `${homeRef}/room/4`,
      value: "(...)",
    },
    { operation: "accessory_placement", target_ref: LAMP, name: "№!" },
    { operation: "room_create", target_ref: homeRef, name: "?!" },
  ]) {
    const refused = await client.callTool({
      name: "prepare_native_change",
      arguments: { reason: "Имя", ...args },
    });
    assert.equal(refused.isError, true, args.operation);
    assert.equal(
      refused.structuredContent.error.code,
      "name_characters_unsupported",
    );
  }
  assert.equal(
    hub.requests.some(({ method }) => /\.(update|create)$/.test(method)),
    false,
  );
});

test("a rename sent with name instead of value says which field to use", async (t) => {
  const { client } = await setup(t);
  for (const [operation, target_ref] of [
    ["room_name", `${homeRef}/room/4`],
    ["service_name", `${LAMP}/service/13`],
  ]) {
    const refused = await client.callTool({
      name: "prepare_native_change",
      arguments: { operation, target_ref, name: "Кухня", reason: "Имя" },
    });
    assert.equal(refused.isError, true);
    assert.match(refused.structuredContent.error.message, /\bvalue\b/);
  }
});

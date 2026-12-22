import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  diffHomeSnapshots,
  evaluateRulesOnChange,
  homeSnapshot,
  loadHomeFixture,
  startSimulatedHub,
} from "./support/simulated-hub.mjs";

// Virtual switches, buttons and sensors the owner asks for by voice:
// «Сделай виртуальный выключатель „Режим гостей“ в гостиной», «Добавь
// виртуальный датчик протечки в ванную … сымитируй протечку», «Удали кнопку
// Десерт». The hub's behaviour the simulator follows is in
// research/protocol/2026-10-23-virtual-devices.md.
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const homeRef = "spruthub://hub/sim-apartment-01";
const LIVING_ROOM = 3;
const BATHROOM = 8;
const roomRef = (id) => `${homeRef}/room/${id}`;
const accessoryRef = (id) => `${homeRef}/accessory/${id}`;
// «Десерт»: a virtual scene button of the owner's kind that starts one
// BLOCK, exported to Alice.
const DESSERT = 40;
const DESSERT_SCENE = "20";
// A virtual switch with nothing referring to it.
const GUEST_MODE = 41;

function withVirtualDevices(fixture) {
  fixture.accessories.push(
    {
      id: DESSERT,
      roomId: LIVING_ROOM,
      name: "Десерт",
      virtual: true,
      services: [
        {
          sId: 13,
          type: "StatelessProgrammableSwitch",
          name: "Десерт",
          characteristics: [
            { cId: 14, type: "Name", value: "Десерт" },
            { cId: 15, type: "ProgrammableSwitchEvent", value: 0 },
          ],
        },
      ],
    },
    {
      id: GUEST_MODE,
      roomId: LIVING_ROOM,
      name: "Режим гостей",
      virtual: true,
      services: [
        {
          sId: 13,
          type: "Switch",
          name: "Режим гостей",
          characteristics: [
            { cId: 14, type: "Name", value: "Режим гостей" },
            { cId: 15, type: "On", value: false },
          ],
        },
      ],
    },
  );
  fixture.scenarios.push({
    index: DESSERT_SCENE,
    name: "Сцена Десерт",
    desc: "",
    type: "BLOCK",
    active: true,
    data: {
      targets: [
        {
          type: "if",
          mode: "EVERY",
          if: {
            type: "condition",
            mode: "AND",
            conditions: [
              {
                type: "characteristic",
                aId: DESSERT,
                sId: 13,
                cId: 15,
                hs: "StatelessProgrammableSwitch",
                hc: "ProgrammableSwitchEvent",
                cond: "=",
                value: "0",
                trigger: true,
                time: 0,
                timeCond: "",
              },
            ],
          },
          // biome-ignore lint/suspicious/noThenProperty: native SprutHub BLOCK key.
          then: [
            {
              type: "service",
              aId: 16,
              sId: 13,
              hs: "Lightbulb",
              characteristics: [
                { type: "set", cId: 14, hc: "On", value: "true" },
              ],
            },
          ],
          else: [],
          then_delay: 0,
          else_delay: 0,
        },
      ],
    },
  });
  const alice = fixture.extensions.find(
    ({ extensionKey }) => extensionKey === "Bridge:yandex",
  );
  alice.exported[String(DESSERT)] = [13];
  Object.assign(alice, { enabled: true, state: "LOADED" });
  return fixture;
}

async function setup(t, { patch = (fixture) => fixture, faults } = {}) {
  const hub = await startSimulatedHub(
    patch(withVirtualDevices(await loadHomeFixture("apartment"))),
    { faults },
  );
  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "sprut-agent-virtual-devices-"),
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
  const client = new Client({ name: "virtual-devices-test", version: "1.0.0" });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
    await hub.close();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  return { hub, client, before: homeSnapshot(hub.state) };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return result.structuredContent;
}

async function refused(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, JSON.stringify(result.structuredContent));
  return result.structuredContent;
}

function prepareDevice(client, { room = LIVING_ROOM, name, type }) {
  return call(client, "prepare_native_change", {
    operation: "virtual_device",
    target_ref: homeRef,
    room_ref: roomRef(room),
    name,
    value: type,
    reason: "Просьба владельца",
  });
}

async function createDevice(client, input) {
  const prepared = await prepareDevice(client, input);
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.next?.tool, "apply_native_change");
  return call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
}

function writes(hub, method) {
  return hub.requests.filter((request) => request.method === method);
}

function created(hub, before) {
  const known = new Set(
    Object.keys(before)
      .filter((key) => key.startsWith("accessory/"))
      .map((key) => Number(key.split("/")[1])),
  );
  return hub.state.accessories.filter(({ id }) => !known.has(id));
}

function ownServices(accessory) {
  return accessory.services.filter(
    ({ type }) => type !== "AccessoryInformation",
  );
}

function readingOf(hub, { aId, sId, cId }) {
  const characteristic = hub.state.accessories
    .find(({ id }) => id === aId)
    .services.find((service) => service.sId === sId)
    .characteristics.find((entry) => entry.cId === cId);
  return Object.values(characteristic.control.value)[0];
}

test("«Сделай виртуальный выключатель „Режим гостей“ в гостиной» creates one virtual switch there, even when the hub answers slowly", async (t) => {
  const { hub, client, before } = await setup(t, {
    // No switch of that name yet; the hub takes longer to create than to
    // answer an ordinary request (4-9 s live).
    patch: (fixture) => {
      fixture.accessories = fixture.accessories.filter(
        ({ id }) => id !== GUEST_MODE,
      );
      return fixture;
    },
  });
  hub.delayReplies("accessory.create", 3_000);
  const applied = await createDevice(client, {
    name: "Режим гостей",
    type: "Switch",
  });
  assert.equal(applied.status, "applied");
  const [device, ...others] = created(hub, before);
  assert.deepEqual(others, []);
  assert.equal(device.name, "Режим гостей");
  assert.equal(device.roomId, LIVING_ROOM);
  assert.equal(device.virtual, true);
  assert.deepEqual(
    ownServices(device).map(({ type, name }) => ({ type, name })),
    [{ type: "Switch", name: "Режим гостей" }],
  );
  assert.equal(applied.device.ref, accessoryRef(device.id));
  assert.equal(applied.device.room.name, "Гостиная");
  assert.equal(writes(hub, "accessory.create").length, 1);

  const page = await call(client, "find_devices", {
    home_ref: homeRef,
    room_ref: roomRef(LIVING_ROOM),
  });
  const names = page.rooms.flatMap((room) =>
    room.devices.map(({ name }) => name),
  );
  assert.equal(names.filter((name) => name === "Режим гостей").length, 1);
  // Nothing of the owner's changed.
  assert.deepEqual(
    diffHomeSnapshots(before, homeSnapshot(hub.state)).filter(
      ({ key }) =>
        !key.includes(`/${device.id}`) && !key.includes(`${device.id}.`),
    ),
    [],
  );
});

test("a name too long, a type not offered or a missing room is refused before any write", async (t) => {
  const { hub, client } = await setup(t);
  const tooLong = await refused(client, "prepare_native_change", {
    operation: "virtual_device",
    target_ref: homeRef,
    room_ref: roomRef(LIVING_ROOM),
    name: "Очень длинное имя виртуального выключателя",
    value: "Switch",
    reason: "Просьба владельца",
  });
  assert.equal(tooLong.error.code, "name_too_long");
  for (const refusedType of [
    "FilterMaintenance",
    "AccessoryInformation",
    "CameraRTPStreamManagement",
    "AudioStreamManagement",
    "DataStreamTransportManagement",
    "Microphone",
    "Speaker",
    "NotARealService",
  ]) {
    const refusedService = await refused(client, "prepare_native_change", {
      operation: "virtual_device",
      target_ref: homeRef,
      room_ref: roomRef(LIVING_ROOM),
      name: "Системный",
      value: refusedType,
      reason: "Просьба владельца",
    });
    assert.equal(
      refusedService.error.code,
      "unsupported_virtual_device_type",
      refusedType,
    );
    assert.ok(Array.isArray(refusedService.supported_types), refusedType);
  }
  const noRoom = await refused(client, "prepare_native_change", {
    operation: "virtual_device",
    target_ref: homeRef,
    room_ref: roomRef(99),
    name: "Режим",
    value: "Switch",
    reason: "Просьба владельца",
  });
  assert.equal(noRoom.error.code, "room_not_found");
  // The hub dropped an emoji from a room name; a device name is held to the
  // same rule, so a lost answer can still find the device by its name.
  const emoji = await refused(client, "prepare_native_change", {
    operation: "virtual_device",
    target_ref: homeRef,
    room_ref: roomRef(LIVING_ROOM),
    name: "Вечеринка 🎉",
    value: "Switch",
    reason: "Просьба владельца",
  });
  assert.equal(emoji.error.code, "name_characters_unsupported");
  assert.deepEqual(writes(hub, "accessory.create"), []);
});

test("a virtual device of the same name in the room is named to the owner and not created", async (t) => {
  const { hub, client } = await setup(t);
  const prepared = await prepareDevice(client, {
    name: "Режим гостей",
    type: "Switch",
  });
  assert.equal(typeof prepared.tell_owner, "string");
  assert.equal(prepared.next, undefined);
  assert.deepEqual(prepared.matching_devices, [
    { ref: accessoryRef(GUEST_MODE), name: "Режим гостей" },
  ]);
  assert.deepEqual(writes(hub, "accessory.create"), []);
});

test("a lost create reply is unknown with the new device as a candidate, and undo deletes nothing", async (t) => {
  const { hub, client, before } = await setup(t, {
    faults: { droppedReply: [{ method: "accessory.create" }] },
  });
  const prepared = await prepareDevice(client, {
    name: "Ночной режим",
    type: "Switch",
  });
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "uncertain");
  const [device] = created(hub, before);
  assert.deepEqual(applied.candidate_devices, [
    { ref: accessoryRef(device.id), name: "Ночной режим" },
  ]);
  const restored = await call(client, "restore_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(restored.status, "not_owned");
  assert.deepEqual(writes(hub, "accessory.delete"), []);
  assert.equal(writes(hub, "accessory.create").length, 1);
});

test("undo of a creation deletes only that device, and not while a scenario refers to it", async (t) => {
  const { hub, client, before } = await setup(t);
  const applied = await createDevice(client, {
    room: BATHROOM,
    name: "Тест протечки",
    type: "LeakSensor",
  });
  const [sensor] = created(hub, before);
  // The owner builds a scenario on it in the app.
  const scene = structuredClone(
    hub.state.scenarios.find(({ index }) => index === DESSERT_SCENE),
  );
  const leak = ownServices(sensor)[0].characteristics.find(
    ({ control }) => control.type === "LeakDetected",
  );
  const data = JSON.parse(scene.data);
  Object.assign(data.targets[0].if.conditions[0], {
    aId: sensor.id,
    sId: leak.sId,
    cId: leak.cId,
    hs: "LeakSensor",
    hc: "LeakDetected",
    value: "1",
  });
  hub.state.scenarios.push({
    ...scene,
    index: "21",
    name: "Протечка: свет",
    data: JSON.stringify(data),
  });
  const blocked = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(blocked.status, "conflict");
  assert.equal(blocked.conflict_reason, "virtual_device_in_use");
  assert.deepEqual(
    blocked.dependencies.scenarios.map(({ name }) => name),
    ["Протечка: свет"],
  );
  assert.deepEqual(writes(hub, "accessory.delete"), []);

  hub.state.scenarios = hub.state.scenarios.filter(
    ({ index }) => index !== "21",
  );
  const restored = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(restored.status, "restored");
  assert.deepEqual(
    writes(hub, "accessory.delete").map(
      ({ params }) => params.accessory.delete.id,
    ),
    [sensor.id],
  );
  assert.deepEqual(diffHomeSnapshots(before, homeSnapshot(hub.state)), []);
});

test("«сымитируй протечку» writes the virtual leak sensor, the reading shows it and an active scenario on it fires", async (t) => {
  const { hub, client, before } = await setup(t);
  await createDevice(client, {
    room: BATHROOM,
    name: "Тест протечки",
    type: "LeakSensor",
  });
  const [sensor] = created(hub, before);
  const service = ownServices(sensor)[0];
  const leak = service.characteristics.find(
    ({ control }) => control.type === "LeakDetected",
  );
  const leakRef = `${accessoryRef(sensor.id)}/service/${service.sId}/characteristic/${leak.cId}`;
  const page = await call(client, "find_devices", {
    home_ref: homeRef,
    room_ref: roomRef(BATHROOM),
    values: true,
  });
  const shown = page.rooms
    .flatMap((room) => room.devices)
    .find(({ name }) => name === "Тест протечки")
    .services[0].values.find(({ type }) => type === "LeakDetected");
  assert.equal(shown.writable, true);

  // The owner's scenario: a leak in the bathroom switches the floor lamp on.
  const block = await call(client, "prepare_native_change", {
    operation: "block_create",
    target_ref: homeRef,
    name: "Протечка: торшер",
    description: "Протечка в ванной включает торшер",
    active: true,
    on_start: false,
    sync: false,
    data: {
      targets: [
        {
          type: "if",
          mode: "EVERY",
          if: {
            type: "condition",
            mode: "AND",
            conditions: [
              {
                type: "characteristic",
                aId: sensor.id,
                sId: service.sId,
                cId: leak.cId,
                hs: "LeakSensor",
                hc: "LeakDetected",
                cond: "=",
                value: "1",
                trigger: true,
                time: 0,
                timeCond: "",
              },
            ],
          },
          // biome-ignore lint/suspicious/noThenProperty: native SprutHub BLOCK key.
          then: [
            {
              type: "service",
              aId: 16,
              sId: 13,
              hs: "Lightbulb",
              characteristics: [
                { type: "set", cId: 14, hc: "On", value: "true" },
              ],
            },
          ],
          else: [],
          then_delay: 0,
          else_delay: 0,
        },
      ],
    },
    reason: "Сценарий на протечку",
  });
  const blockApplied = await call(client, "apply_native_change", {
    change_ref: block.change_ref,
  });
  assert.equal(blockApplied.status, "applied");

  const sent = await call(client, "send_device_commands", {
    home_ref: homeRef,
    commands: [{ target_ref: leakRef, value: 1 }],
    reason: "Сымитировать протечку",
  });
  assert.equal(sent.results[0].status, "applied", JSON.stringify(sent));
  assert.equal(sent.results[0].observed_value, 1);
  assert.equal(readingOf(hub, leak), 1);
  const rules = evaluateRulesOnChange(hub.state, {
    preset: [{ ...leak, value: 0 }],
    change: { aId: leak.aId, sId: leak.sId, cId: leak.cId, value: 1 },
  });
  assert.deepEqual(
    rules.fired.map(
      (index) => hub.state.scenarios.find((s) => s.index === index).name,
    ),
    ["Протечка: торшер"],
  );

  // A value the sensor does not have is refused before any write, and a
  // physical sensor's reading is never written.
  const updates = writes(hub, "characteristic.update").length;
  const invalid = await refused(client, "send_device_commands", {
    home_ref: homeRef,
    commands: [{ target_ref: leakRef, value: 7 }],
    reason: "Сымитировать протечку",
  });
  assert.ok(invalid.error);
  const physical = await refused(client, "send_device_commands", {
    home_ref: homeRef,
    commands: [
      {
        target_ref: `${accessoryRef(37)}/service/13/characteristic/14`,
        value: 1,
      },
    ],
    reason: "Сымитировать протечку",
  });
  assert.ok(physical.error);
  assert.equal(writes(hub, "characteristic.update").length, updates);

  // «Верни как было» puts the reading back.
  const restored = await call(client, "restore_native_change", {
    change_ref: sent.group_ref,
  });
  assert.equal(readingOf(hub, leak), 0, JSON.stringify(restored));
});

test("pressing a virtual button is sent each time, says it is a press and is not undone", async (t) => {
  const { hub, client } = await setup(t);
  const press = `${accessoryRef(DESSERT)}/service/13/characteristic/15`;
  const sent = await call(client, "send_device_commands", {
    home_ref: homeRef,
    commands: [{ target_ref: press, value: 0 }],
    reason: "Запустить сцену Десерт",
  });
  const [result] = sent.results;
  assert.equal(result.status, "applied", JSON.stringify(sent));
  assert.equal(result.sent, true);
  assert.equal(result.restore_supported, false);
  assert.match(result.note, /press/);
  assert.equal(writes(hub, "characteristic.update").length, 1);
  // A physical button cannot be pressed from here.
  await refused(client, "send_device_commands", {
    home_ref: homeRef,
    commands: [
      {
        target_ref: `${accessoryRef(39)}/service/13/characteristic/14`,
        value: 0,
      },
    ],
    reason: "Нажать кнопку",
  });
  assert.equal(writes(hub, "characteristic.update").length, 1);
});

test("«Удали кнопку Десерт» names the scenario it starts before anything is deleted; undo brings the button back without its links", async (t) => {
  const { hub, client, before } = await setup(t);
  const prepared = await call(client, "prepare_native_change", {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(DESSERT),
    reason: "Удалить кнопку Десерт",
  });
  assert.equal(prepared.status, "prepared");
  assert.equal(typeof prepared.tell_owner, "string");
  assert.equal(prepared.next, undefined);
  assert.deepEqual(
    prepared.dependencies.scenarios.map(({ name }) => name),
    ["Сцена Десерт"],
  );
  assert.deepEqual(
    prepared.dependencies.bridges.map(({ name }) => name),
    ["Яндекс Алиса"],
  );
  assert.deepEqual(writes(hub, "accessory.delete"), []);

  // The owner says yes.
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied");
  assert.equal(
    hub.state.accessories.some(({ id }) => id === DESSERT),
    false,
  );
  assert.ok(hub.state.scenarios.some(({ index }) => index === DESSERT_SCENE));

  const restored = await call(client, "restore_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(restored.status, "restored", JSON.stringify(restored));
  const [again] = created(hub, before);
  assert.notEqual(again.id, DESSERT);
  assert.equal(again.name, "Десерт");
  assert.equal(again.roomId, LIVING_ROOM);
  assert.deepEqual(
    ownServices(again).map(({ type, name }) => ({ type, name })),
    [{ type: "StatelessProgrammableSwitch", name: "Десерт" }],
  );
  assert.equal(restored.recreated_device.ref, accessoryRef(again.id));
  assert.match(JSON.stringify(restored.not_restored), /Сцена Десерт/);
});

test("the hub's own logic of a virtual lamp is no reason to ask, a LOGIC of the home is", async (t) => {
  const { hub, client, before } = await setup(t);
  const prepared = await call(client, "prepare_native_change", {
    operation: "virtual_device",
    target_ref: homeRef,
    room_ref: roomRef(LIVING_ROOM),
    name: "Проба",
    value: "Lightbulb",
    characteristic_types: ["Brightness"],
    reason: "Создать лампу",
  });
  await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  const [lamp] = created(hub, before);
  assert.ok(hub.state.logics.some(({ aId }) => aId === lamp.id));
  const deletion = {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(lamp.id),
    reason: "Удалить лампу",
  };
  const plain = await call(client, "prepare_native_change", deletion);
  assert.equal(plain.tell_owner, undefined, plain.tell_owner);
  assert.equal(plain.next?.tool, "apply_native_change");
  assert.deepEqual(plain.dependencies.logics, []);

  hub.state.logics.push({
    aId: lamp.id,
    sId: ownServices(lamp)[0].sId,
    type: "21",
    name: "Плавное включение",
    active: true,
  });
  const used = await call(client, "prepare_native_change", deletion);
  assert.equal(typeof used.tell_owner, "string");
  assert.equal(used.next, undefined);
  assert.deepEqual(used.dependencies.logics, [
    { ref: `${homeRef}/scenario/21`, name: "Плавное включение" },
  ]);
});

// The hub refusing to create the device again is a refusal, not a create
// that may have happened: the deletion stays applied, and the next undo
// sends the create again.
test("a refused re-creation leaves the deletion applied and undo tries again", async (t) => {
  const { hub, client, before } = await setup(t);
  const prepared = await call(client, "prepare_native_change", {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
    reason: "Удалить режим гостей",
  });
  await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  hub.refuseNext("accessory.create", {
    code: -32602,
    message: "Param is empty: 'name'",
  });
  const refused = await client.callTool({
    name: "restore_native_change",
    arguments: { change_ref: prepared.change_ref },
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.hub_effect, "not_applied");
  const seen = await call(client, "get_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(seen.status, "applied");
  const again = await call(client, "restore_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(again.status, "restored");
  assert.equal(writes(hub, "accessory.create").length, 2);
  assert.equal(created(hub, before).length, 1);
});

// Code is a dependency too: a LOGIC that reads «Режим гостей» by its id is
// named before the switch is deleted, and it stops the undo of a creation.
test("code that names a virtual device by id is named before it is deleted", async (t) => {
  const { hub, client, before } = await setup(t);
  const logic = (index, aId) => ({
    index,
    name: `Гостевой свет ${index}`,
    desc: "",
    type: "LOGIC",
    active: true,
    data: [
      'info = { name: "Гостевой свет", description: "", onStart: false };',
      "function trigger(source, value, variables, options, context) {",
      `  if (Hub.getCharacteristic(${aId}, 15).getValue()) log("гости");`,
      "}",
    ].join("\n"),
  });
  hub.state.scenarios.push(logic("30", GUEST_MODE));
  const prepared = await call(client, "prepare_native_change", {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
    reason: "Удалить режим гостей",
  });
  assert.equal(typeof prepared.tell_owner, "string");
  assert.equal(prepared.next, undefined);
  assert.deepEqual(
    prepared.dependencies.code.map(({ name }) => name),
    ["Гостевой свет 30"],
  );

  const applied = await createDevice(client, {
    name: "Режим вечеринки",
    type: "Switch",
  });
  const [device] = created(hub, before);
  hub.state.scenarios.push(logic("31", device.id));
  const restored = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(restored.status, "conflict");
  assert.equal(restored.conflict_reason, "virtual_device_in_use");
  assert.deepEqual(writes(hub, "accessory.delete"), []);
});

// A shared list of lamps is code that reaches the device too: the code is
// named before the delete and stops the undo of a creation.
test("code that keeps a virtual device in its list of ids is named before it is deleted", async (t) => {
  const { hub, client, before } = await setup(t);
  const scenes = (index, aId) => ({
    index,
    name: `Сцены ${index}`,
    desc: "",
    type: "GLOBAL",
    active: true,
    data: [
      `global.SCENE_LIGHTS = [15, ${aId}];`,
      "global.scene = function () {",
      "  global.SCENE_LIGHTS.forEach(function (id) {",
      "    Hub.getAccessory(id);",
      "  });",
      "};",
    ].join("\n"),
  });
  hub.state.scenarios.push(scenes("30", GUEST_MODE));
  const prepared = await call(client, "prepare_native_change", {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
    reason: "Удалить режим гостей",
  });
  assert.equal(typeof prepared.tell_owner, "string");
  assert.deepEqual(
    prepared.dependencies.code.map(({ name, found_by }) => [name, found_by]),
    [["Сцены 30", ["accessory_id_list"]]],
  );

  const applied = await createDevice(client, {
    name: "Режим вечеринки",
    type: "Switch",
  });
  const [device] = created(hub, before);
  hub.state.scenarios.push(scenes("31", device.id));
  const restored = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(restored.status, "conflict");
  assert.equal(restored.conflict_reason, "virtual_device_in_use");
  assert.deepEqual(writes(hub, "accessory.delete"), []);
});

// What the owner agreed to lose is the way a named dependant uses the device:
// one more way is news to them.
const ONE_MORE_WAY = {
  "code that held its id in a list and now calls the hub with it": {
    prepare: ({ state }) =>
      state.scenarios.push({
        index: "30",
        name: "Гостевые сцены",
        desc: "",
        type: "GLOBAL",
        active: true,
        data: `global.LIGHTS = [15, ${GUEST_MODE}];\nglobal.scene = function () { global.LIGHTS.forEach(function (id) { Hub.getAccessory(id); }); };`,
      }),
    more: ({ state }) => {
      state.scenarios.at(-1).data +=
        `\nglobal.guests = function () { return Hub.getCharacteristic(${GUEST_MODE}, 15).getValue(); };`;
    },
    named: ({ code }) => code.flatMap(({ found_by }) => found_by),
    expected: ["accessory_id", "accessory_id_list"],
  },
  "a logic assigned to one more service of it": {
    patch: (fixture) => {
      const guest = fixture.accessories.find(({ id }) => id === GUEST_MODE);
      guest.services.push({
        ...structuredClone(guest.services[0]),
        sId: 16,
        characteristics: [
          { cId: 17, type: "Name", value: "Режим гостей 2" },
          { cId: 18, type: "On", value: false },
        ],
      });
      return fixture;
    },
    prepare: ({ state }) => assignLeakLogic(state, 13),
    more: ({ state }) => assignLeakLogic(state, 16),
    named: ({ logics }) => logics.length,
    expected: 2,
  },
};

function assignLeakLogic(state, sId) {
  const assigned = state.logics.find(({ type }) => type === "9");
  state.logics.push({ ...assigned, aId: GUEST_MODE, sId });
}

for (const [way, ways] of Object.entries(ONE_MORE_WAY)) {
  test(`${way} after prepare stops the deletion of a virtual device, however often that change is applied`, async (t) => {
    const { hub, client } = await setup(t, { patch: ways.patch });
    ways.prepare(hub);
    const prepared = await call(client, "prepare_native_change", {
      operation: "virtual_device_delete",
      target_ref: accessoryRef(GUEST_MODE),
      reason: "Удалить режим гостей",
    });
    assert.equal(typeof prepared.tell_owner, "string");
    ways.more(hub);
    const held = await call(client, "apply_native_change", {
      change_ref: prepared.change_ref,
    });
    assert.equal(held.status, "conflict");
    assert.equal(held.conflict_reason, "dependencies_changed");
    assert.deepEqual(ways.named(held.dependencies), ways.expected);

    // The answer holds what is there now, and still nobody agreed to it.
    const { change_ref } = prepared;
    for (const tool of ["apply_native_change", "get_native_change"]) {
      const again = await call(client, tool, { change_ref });
      assert.equal(again.status, "conflict", tool);
      assert.deepEqual(again.next, held.next, tool);
    }
    await call(client, "restore_native_change", { change_ref });
    await call(client, "apply_native_change", { change_ref });
    assert.deepEqual(writes(hub, "accessory.delete"), []);

    assert.ok(held.message);
    const anew = await call(client, held.next.tool, held.next.arguments);
    assert.equal(anew.status, "prepared");
    assert.equal(typeof anew.tell_owner, "string");
    const deleted = await call(client, "apply_native_change", {
      change_ref: anew.change_ref,
    });
    assert.equal(deleted.status, "applied");
    assert.equal(writes(hub, "accessory.delete").length, 1);
  });
}

// A home with more code scenarios than one search reads: what was not read
// is named, but only a reference found stops the undo of a creation.
test("code left unread does not stop the undo of a creation", async (t) => {
  const { hub, client } = await setup(t);
  for (let index = 100; index < 130; index += 1) {
    hub.state.scenarios.push({
      index: String(index),
      name: `Код ${index}`,
      desc: "",
      type: "LOGIC",
      active: false,
      data: 'info = { name: "Код", description: "", onStart: false };',
    });
  }
  const applied = await createDevice(client, {
    name: "Режим вечеринки",
    type: "Switch",
  });
  const restored = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(restored.status, "restored", JSON.stringify(restored));
  assert.ok(restored.code_unread?.length > 0, JSON.stringify(restored));
  assert.equal(writes(hub, "accessory.delete").length, 1);
});

// The parser refuses Nashorn's «for each», so a list in that code stays
// unseen: named as unread, and it stops no undo.
test("code the parser refuses is named as unread before a delete and does not stop the undo of a creation", async (t) => {
  const { hub, client } = await setup(t);
  hub.state.scenarios.push({
    index: "30",
    name: "Сцены for each",
    desc: "",
    type: "GLOBAL",
    active: true,
    data: `var lamps = [${GUEST_MODE}];\nfor each (var id in lamps) { Hub.getAccessory(id); }`,
  });
  const notParsed = {
    ref: `${homeRef}/scenario/30`,
    reason: "not_parsed",
  };
  const prepared = await call(client, "prepare_native_change", {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
    reason: "Удалить режим гостей",
  });
  assert.deepEqual(prepared.dependencies.code, []);
  assert.deepEqual(prepared.dependencies.code_unread, [notParsed]);
  assert.equal(typeof prepared.tell_owner, "string");

  const applied = await createDevice(client, {
    name: "Режим вечеринки",
    type: "Switch",
  });
  const restored = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(restored.status, "restored", JSON.stringify(restored));
  assert.deepEqual(restored.code_unread, [notParsed]);
  assert.equal(writes(hub, "accessory.delete").length, 1);
});

// The id the change saved may now hold another device: the created one was
// deleted and the id given to a physical device, or the owner renamed it
// and holds it for theirs. Undo deletes neither, and the change says so.
test("undo of a creation deletes only the device it created, unchanged", async (t) => {
  const { hub, client, before } = await setup(t);
  const applied = await createDevice(client, {
    name: "Режим вечеринки",
    type: "Switch",
  });
  const [device] = created(hub, before);
  Object.assign(device, { virtual: false, name: "Розетка обогревателя" });
  const seen = await call(client, "get_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(seen.status, "conflict");
  const other = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(other.status, "conflict");

  const renamed = await createDevice(client, {
    name: "Режим отпуска",
    type: "Switch",
  });
  hub.state.accessories.find(({ name }) => name === "Режим отпуска").name =
    "Отпуск";
  const kept = await call(client, "restore_native_change", {
    change_ref: renamed.change_ref,
  });
  assert.equal(kept.status, "conflict");
  assert.deepEqual(writes(hub, "accessory.delete"), []);
});

test("a virtual device nothing refers to is deleted without asking, and a physical one not here", async (t) => {
  const { hub, client } = await setup(t);
  const prepared = await call(client, "prepare_native_change", {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
    reason: "Удалить режим гостей",
  });
  assert.equal(prepared.tell_owner, undefined);
  assert.equal(prepared.next?.tool, "apply_native_change");
  const lamp = await refused(client, "prepare_native_change", {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(16),
    reason: "Удалить торшер",
  });
  assert.equal(lamp.error.code, "device_in_controller");
  assert.deepEqual(writes(hub, "accessory.delete"), []);
});

test("virtual_device accepts any non-system service.types entry and optional characteristic_types, preserving them on delete restore", async (t) => {
  const { hub, client, before } = await setup(t);

  // 1. Virtual Lightbulb with all 4 optional controls.
  const preparedLight = await call(client, "prepare_native_change", {
    operation: "virtual_device",
    target_ref: homeRef,
    room_ref: roomRef(LIVING_ROOM),
    name: "Виртуальная лампа",
    value: "Lightbulb",
    characteristic_types: [
      "Brightness",
      "Hue",
      "Saturation",
      "ColorTemperature",
    ],
    reason: "Создать полную виртуальную RGBW-лампу",
  });
  assert.equal(preparedLight.status, "prepared");
  const appliedLight = await call(client, "apply_native_change", {
    change_ref: preparedLight.change_ref,
  });
  assert.equal(appliedLight.status, "applied");
  assert.deepEqual(
    writes(hub, "accessory.create").at(-1).params.accessory.create.services[0],
    {
      type: "Lightbulb",
      name: "Виртуальная лампа",
      optional: ["Brightness", "Hue", "Saturation", "ColorTemperature"],
    },
  );
  const createdLight = hub.state.accessories.find(
    ({ name }) => name === "Виртуальная лампа",
  );
  assert.deepEqual(
    ownServices(createdLight)[0]
      .characteristics.map(({ control }) => control.type)
      .filter((type) => type !== "Name"),
    [
      "On",
      "Brightness",
      "Hue",
      "Saturation",
      "ColorTemperature",
      "C_ColorMode",
    ],
  );
  const colorModeCreated = ownServices(createdLight)[0].characteristics.find(
    ({ control }) => control.type === "C_ColorMode",
  );
  assert.equal(colorModeCreated.control.read, true);
  assert.equal(colorModeCreated.control.write, false);

  // 2. Delete and restore the virtual Lightbulb -> recreated device keeps all 4 optional characteristics + auto C_ColorMode.
  const delPrepared = await call(client, "prepare_native_change", {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(createdLight.id),
    reason: "Удалить виртуальную лампу",
  });
  assert.equal(delPrepared.status, "prepared");
  const delApplied = await call(client, "apply_native_change", {
    change_ref: delPrepared.change_ref,
  });
  assert.equal(delApplied.status, "applied");
  const delRestored = await call(client, "restore_native_change", {
    change_ref: delPrepared.change_ref,
  });
  assert.equal(delRestored.status, "restored");
  const recreatedLight = hub.state.accessories.find(
    ({ name }) => name === "Виртуальная лампа",
  );
  assert.ok(recreatedLight);
  assert.equal(
    delRestored.recreated_device.ref,
    accessoryRef(recreatedLight.id),
  );
  assert.equal(writes(hub, "accessory.delete").length, 1);
  assert.equal(writes(hub, "accessory.create").length, 2);
  assert.deepEqual(
    writes(hub, "accessory.create").at(-1).params.accessory.create.services[0]
      .optional,
    ["Brightness", "Hue", "Saturation", "ColorTemperature"],
  );
  assert.deepEqual(
    ownServices(recreatedLight)[0]
      .characteristics.map(({ control }) => control.type)
      .filter((type) => type !== "Name"),
    [
      "On",
      "Brightness",
      "Hue",
      "Saturation",
      "ColorTemperature",
      "C_ColorMode",
    ],
  );

  // 3. Previously hardcoded-out service types (Thermostat with optional CurrentRelativeHumidity, WindowCovering, C_WattMeter) work.
  const preparedThermo = await call(client, "prepare_native_change", {
    operation: "virtual_device",
    target_ref: homeRef,
    room_ref: roomRef(LIVING_ROOM),
    name: "Климат зала",
    value: "Thermostat",
    characteristic_types: ["CurrentRelativeHumidity"],
    reason: "Создать виртуальный термостат с влажностью",
  });
  const appliedThermo = await call(client, "apply_native_change", {
    change_ref: preparedThermo.change_ref,
  });
  assert.equal(appliedThermo.status, "applied");
  const thermo = hub.state.accessories.find(
    ({ name }) => name === "Климат зала",
  );
  assert.ok(
    ownServices(thermo)[0].characteristics.some(
      ({ control }) => control.type === "CurrentRelativeHumidity",
    ),
  );
  const appliedCurtain = await createDevice(client, {
    name: "Виртуальные шторы",
    type: "WindowCovering",
  });
  assert.equal(appliedCurtain.status, "applied");
  const appliedMeter = await createDevice(client, {
    name: "Виртуальный счётчик",
    type: "C_WattMeter",
  });
  assert.equal(appliedMeter.status, "applied");

  // 4. Invalid characteristic_types (Name, already-required, unknown, duplicate) are refused with available_optional and 0 writes.
  const writesBeforeInvalid = writes(hub, "accessory.create").length;
  for (const badTypes of [
    ["Name"],
    ["On"],
    ["NotACharacteristic"],
    ["Brightness", "Brightness"],
  ]) {
    const err = await refused(client, "prepare_native_change", {
      operation: "virtual_device",
      target_ref: homeRef,
      room_ref: roomRef(LIVING_ROOM),
      name: "Плохие опции",
      value: "Lightbulb",
      characteristic_types: badTypes,
      reason: "Проверка валидации characteristic_types",
    });
    assert.equal(
      err.error.code,
      "unsupported_virtual_device_characteristics",
      JSON.stringify(badTypes),
    );
    assert.deepEqual(err.available_optional, [
      "Brightness",
      "Hue",
      "Saturation",
      "ColorTemperature",
    ]);
    assert.ok(
      err.contract,
      "invalid virtual_device characteristic_types should include inline compact contract",
    );
  }
  assert.equal(writes(hub, "accessory.create").length, writesBeforeInvalid);
  assert.ok(created(hub, before).length >= 3);
});

test("undo of a virtual Lightbulb ignores hub-auto-attached default LightbulbControl but blocks if modified or another logic is assigned", async (t) => {
  const { hub, client, before } = await setup(t);

  // 1. Fresh virtual Lightbulb with Brightness gets SprutHub's default
  // LightbulbControl logic on create and still restores cleanly.
  const preparedClean = await call(client, "prepare_native_change", {
    operation: "virtual_device",
    target_ref: homeRef,
    room_ref: roomRef(LIVING_ROOM),
    name: "Пробная RGBW",
    value: "Lightbulb",
    characteristic_types: [
      "Brightness",
      "Hue",
      "Saturation",
      "ColorTemperature",
    ],
    reason: "Создать временную виртуальную лампу",
  });
  const appliedClean = await call(client, "apply_native_change", {
    change_ref: preparedClean.change_ref,
  });
  assert.equal(appliedClean.status, "applied");
  const [cleanLight] = created(hub, before);
  assert.ok(
    hub.state.logics.some(
      (logic) =>
        logic.aId === cleanLight.id &&
        logic.type === "LightbulbControl" &&
        logic.active === true,
    ),
    "simulated hub must mirror live SprutHub 3.0.0 auto-attaching LightbulbControl",
  );
  const restoredClean = await call(client, "restore_native_change", {
    change_ref: appliedClean.change_ref,
  });
  assert.equal(restoredClean.status, "restored", JSON.stringify(restoredClean));
  assert.deepEqual(diffHomeSnapshots(before, homeSnapshot(hub.state)), []);

  // 2. If the owner toggles the auto-attached default logic, undo refuses with virtual_device_in_use.
  const preparedToggled = await call(client, "prepare_native_change", {
    operation: "virtual_device",
    target_ref: homeRef,
    room_ref: roomRef(LIVING_ROOM),
    name: "Лампа с изменённой логикой",
    value: "Lightbulb",
    characteristic_types: ["Brightness"],
    reason: "Создать диммируемую виртуальную лампу",
  });
  const appliedToggled = await call(client, "apply_native_change", {
    change_ref: preparedToggled.change_ref,
  });
  assert.equal(appliedToggled.status, "applied");
  const [toggledLight] = created(hub, before);
  const defaultLogic = hub.state.logics.find(
    (logic) =>
      logic.aId === toggledLight.id && logic.type === "LightbulbControl",
  );
  assert.ok(defaultLogic);
  defaultLogic.active = false;
  const blockedToggled = await call(client, "restore_native_change", {
    change_ref: appliedToggled.change_ref,
  });
  assert.equal(blockedToggled.status, "conflict");
  assert.equal(blockedToggled.conflict_reason, "virtual_device_in_use");
  assert.deepEqual(blockedToggled.dependencies.logics, [
    { name: "Связь включения и уровня" },
  ]);

  // 3. If the owner assigns an extra logic (while keeping default untouched), undo refuses and reports only the added logic.
  defaultLogic.active = true;
  hub.state.logics.push({
    aId: toggledLight.id,
    sId: ownServices(toggledLight)[0].sId,
    type: "AdaptiveLighting",
    name: "Адаптивное освещение",
    active: true,
  });
  const blockedExtra = await call(client, "restore_native_change", {
    change_ref: appliedToggled.change_ref,
  });
  assert.equal(blockedExtra.status, "conflict");
  assert.equal(blockedExtra.conflict_reason, "virtual_device_in_use");
  assert.deepEqual(blockedExtra.dependencies.logics, [
    { name: "Адаптивное освещение" },
  ]);
  assert.equal(writes(hub, "accessory.delete").length, 1);

  // Removing the extra logic lets undo succeed cleanly.
  hub.state.logics = hub.state.logics.filter(
    (logic) =>
      !(logic.aId === toggledLight.id && logic.type === "AdaptiveLighting"),
  );
  const restoredAfterRemoval = await call(client, "restore_native_change", {
    change_ref: appliedToggled.change_ref,
  });
  assert.equal(restoredAfterRemoval.status, "restored");
  assert.deepEqual(diffHomeSnapshots(before, homeSnapshot(hub.state)), []);

  // 4. If logic.list fails transiently during apply, apply still settles as
  // applied (the device was created and observed), and undo fails closed
  // because default logics were never observed at creation time.
  const preparedTransient = await call(client, "prepare_native_change", {
    operation: "virtual_device",
    target_ref: homeRef,
    room_ref: roomRef(LIVING_ROOM),
    name: "Лампа при сбое logic.list",
    value: "Lightbulb",
    characteristic_types: ["Brightness"],
    reason: "Проверить fail-closed при сбое чтения логик",
  });
  hub.refuseNext("logic.list", {
    code: -32603,
    message: "Temporary logic read error",
  });
  const appliedTransient = await call(client, "apply_native_change", {
    change_ref: preparedTransient.change_ref,
  });
  assert.equal(appliedTransient.status, "applied");
  // Even a follow-up get_native_change must NOT retroactively classify
  // logics as creation-time defaults.
  const observedTransient = await call(client, "get_native_change", {
    change_ref: appliedTransient.change_ref,
  });
  assert.equal(observedTransient.status, "applied");
  const blockedTransient = await call(client, "restore_native_change", {
    change_ref: appliedTransient.change_ref,
  });
  assert.equal(blockedTransient.status, "conflict");
  assert.equal(blockedTransient.conflict_reason, "virtual_device_in_use");
});

test("a deletion the hub refused stays not applied, and a device the owner then deletes is not brought back", async (t) => {
  const { hub, client, before } = await setup(t);
  const { change_ref } = await call(client, "prepare_native_change", {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
    reason: "Удалить режим гостей",
  });
  hub.refuseNext("accessory.delete", { code: -32001, message: "busy" });
  const refusal = await client.callTool({
    name: "apply_native_change",
    arguments: { change_ref },
  });
  assert.equal(refusal.isError, true);
  assert.equal(refusal.structuredContent.hub_effect, "not_applied");
  const seen = await call(client, "get_native_change", { change_ref });
  assert.equal(seen.status, "not_applied");

  hub.state.accessories.splice(
    hub.state.accessories.findIndex(({ id }) => id === GUEST_MODE),
    1,
  );
  const applied = await call(client, "apply_native_change", { change_ref });
  assert.equal(applied.status, "conflict");
  assert.equal(applied.conflict_reason, "virtual_device_missing");
  const undone = await call(client, "restore_native_change", { change_ref });
  assert.equal(undone.status, "not_owned");
  assert.deepEqual(created(hub, before), []);
});

test("a deletion the hub refused is applied by the same call repeated", async (t) => {
  const { hub, client } = await setup(t);
  const { change_ref } = await call(client, "prepare_native_change", {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
    reason: "Удалить режим гостей",
  });
  hub.refuseNext("accessory.delete", { code: -32001, message: "busy" });
  await client.callTool({
    name: "apply_native_change",
    arguments: { change_ref },
  });
  await call(client, "get_native_change", { change_ref });
  const applied = await call(client, "apply_native_change", { change_ref });
  assert.equal(applied.status, "applied");
  assert.equal(
    hub.state.accessories.some(({ id }) => id === GUEST_MODE),
    false,
  );
});

// Owner hub, 2026-12-22 (research/protocol/2026-12-22-live-outcomes.md): the
// hub creates the device again with its own tile size and no notifications,
// and leaves a dashboard widget of the deleted device empty.
async function guestModeWithSettings(client) {
  const service = `${accessoryRef(GUEST_MODE)}/service/13`;
  for (const change of [
    { operation: "service_grid", target_ref: service, value: "2x1" },
    { operation: "service_visible", target_ref: service, value: false },
    {
      operation: "characteristic_notify",
      target_ref: `${service}/characteristic/15`,
      value: true,
    },
  ]) {
    await prepareAndApply(client, change);
  }
}

async function prepareAndApply(client, change) {
  const prepared = await call(client, "prepare_native_change", {
    reason: "Владелец попросил",
    ...change,
  });
  assert.equal(prepared.status, "prepared", JSON.stringify(prepared));
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  return { prepared, applied };
}

const settingsOf = (accessory) => {
  const [service] = ownServices(accessory);
  const on = service.characteristics.find(
    ({ control }) => control.type === "On",
  );
  return {
    width: service.grid?.width,
    height: service.grid?.height,
    visible: service.visible,
    notify: on.notify === true,
  };
};

test("undo of a deletion gives the device back its tile size, visibility and notifications", async (t) => {
  const { hub, client, before } = await setup(t);
  await guestModeWithSettings(client);
  const wanted = settingsOf(
    hub.state.accessories.find(({ id }) => id === GUEST_MODE),
  );
  assert.deepEqual(wanted, {
    width: 2,
    height: 1,
    visible: false,
    notify: true,
  });

  const { applied } = await prepareAndApply(client, {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
  });
  const restored = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(restored.status, "restored");
  assert.deepEqual(settingsOf(created(hub, before)[0]), wanted);
  assert.doesNotMatch(
    JSON.stringify(restored.not_restored),
    /tile|visib|notif/i,
  );
});

test("a setting the hub refuses on the device made again is named, and the device stays", async (t) => {
  const { hub, client, before } = await setup(t);
  await guestModeWithSettings(client);
  const { applied } = await prepareAndApply(client, {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
  });
  hub.refuseNext("characteristic.update", {
    code: -32603,
    message: "Internal error",
  });
  const restored = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(restored.status, "restored");
  const settings = settingsOf(created(hub, before)[0]);
  assert.deepEqual(settings, {
    width: 2,
    height: 1,
    visible: false,
    notify: false,
  });
  assert.match(JSON.stringify(restored.not_restored), /notification of On/);
  assert.doesNotMatch(JSON.stringify(restored.not_restored), /tile size/);
});

test("a dashboard widget of the device is named before it is deleted and after undo, without a question to the owner", async (t) => {
  const { hub, client } = await setup(t);
  const service = `${accessoryRef(GUEST_MODE)}/service/13`;
  const { applied: dashboard } = await prepareAndApply(client, {
    operation: "dashboard_create",
    target_ref: homeRef,
    name: "Прихожая",
  });
  const column = hub.state.dashboards.at(-1).columns[0];
  const columnRef = `${dashboard.created_dashboard_ref}/column/${column.id}`;
  const { applied: widget } = await prepareAndApply(client, {
    operation: "dashboard_widget_create",
    target_ref: columnRef,
    widget: { type: "service", name: "Гости", item_refs: [service] },
  });
  await prepareAndApply(client, {
    operation: "dashboard_widget_create",
    target_ref: columnRef,
    widget: {
      type: "service",
      name: "Свет",
      item_refs: [`${accessoryRef(16)}/service/13`],
    },
  });

  const { prepared, applied } = await prepareAndApply(client, {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
  });
  assert.equal(prepared.tell_owner, undefined);
  assert.deepEqual(prepared.dashboard_widgets, [
    {
      ref: widget.created_widget_ref,
      name: "Гости",
      dashboard: "Прихожая",
    },
  ]);
  const restored = await call(client, "restore_native_change", {
    change_ref: applied.change_ref,
  });
  assert.equal(restored.status, "restored");
  const named = JSON.stringify(restored.not_restored);
  assert.match(named, /«Гости»[^"]*«Прихожая»/);
  assert.doesNotMatch(named, /«Свет»/);
  // The hub keeps the widget, without the device.
  const [kept] = hub.state.dashboards.at(-1).columns[0].widgets;
  assert.equal(kept.name, "Гости");
  assert.equal(kept.service.items?.length ?? 0, 0);
});

async function widgetOf(hub, client, service) {
  const { applied: dashboard } = await prepareAndApply(client, {
    operation: "dashboard_create",
    target_ref: homeRef,
    name: "Прихожая",
  });
  const column = hub.state.dashboards.at(-1).columns[0];
  const { applied } = await prepareAndApply(client, {
    operation: "dashboard_widget_create",
    target_ref: `${dashboard.created_dashboard_ref}/column/${column.id}`,
    widget: { type: "service", name: "Гости", item_refs: [service] },
  });
  return {
    ref: applied.created_widget_ref,
    name: "Гости",
    dashboard: "Прихожая",
  };
}

test("«верни как было» names a refused setting and an empty widget, also when repeated, and only the refusal leaves it incomplete", async (t) => {
  for (const refusedSetting of [true, false]) {
    const { hub, client } = await setup(t);
    await guestModeWithSettings(client);
    await widgetOf(hub, client, `${accessoryRef(GUEST_MODE)}/service/13`);
    const { applied } = await prepareAndApply(client, {
      operation: "virtual_device_delete",
      target_ref: accessoryRef(GUEST_MODE),
    });
    if (refusedSetting) {
      hub.refuseNext("characteristic.update", {
        code: -32603,
        message: "Internal error",
      });
    }
    for (const note of [undefined, "already_restored"]) {
      const answer = await call(client, "restore_native_change", {
        change_refs: [applied.change_ref],
      });
      assert.equal(answer.status, refusedSetting ? "incomplete" : "ok");
      const [item] = answer.results;
      assert.equal(item.status, "restored");
      assert.equal(item.note, note);
      assert.ok(item.recreated_device?.ref);
      const named = JSON.stringify(item.not_restored);
      assert.match(named, /«Гости»[^"]*«Прихожая»/);
      assert.equal(/notification of On/.test(named), refusedSetting);
    }
  }
});

test("reading an undo that stopped before the settings does not close it: the next undo finishes the same device", async (t) => {
  const { hub, client, before } = await setup(t);
  await guestModeWithSettings(client);
  const { applied } = await prepareAndApply(client, {
    operation: "virtual_device_delete",
    target_ref: accessoryRef(GUEST_MODE),
  });
  const change = { change_ref: applied.change_ref };
  hub.refuseNext("accessory.get", { code: -32603, message: "Internal error" });
  const stopped = await refused(client, "restore_native_change", change);
  assert.equal(stopped.error.hub_effect ?? stopped.hub_effect, "partial");

  for (let read = 0; read < 2; read += 1) {
    const unfinished = await call(client, "get_native_change", change);
    assert.notEqual(unfinished.status, "restored");
    assert.match(unfinished.message ?? "", /tile size/);
    assert.equal(unfinished.restore_supported, true);
    const { changes } = await call(client, "get_native_change", {
      entity_ref: accessoryRef(GUEST_MODE),
    });
    const line = changes.find(
      ({ change_ref: ref }) => ref === applied.change_ref,
    );
    assert.equal(line.restore_supported, true);
    assert.deepEqual(unfinished.next, {
      tool: "restore_native_change",
      arguments: change,
    });
  }
  const restored = await call(client, "restore_native_change", change);
  assert.equal(restored.status, "restored");
  assert.equal(restored.next, undefined);
  const devices = created(hub, before);
  assert.equal(devices.length, 1);
  assert.deepEqual(settingsOf(devices[0]), {
    width: 2,
    height: 1,
    visible: false,
    notify: true,
  });
});

test("undo of a creation names the dashboard widget left without the device, without a question", async (t) => {
  const { hub, client } = await setup(t);
  const device = await createDevice(client, {
    name: "Режим гостей 2",
    type: "Switch",
  });
  const widget = await widgetOf(hub, client, device.device.service_ref);
  for (const reference of [
    { change_ref: device.change_ref },
    { change_refs: [device.change_ref] },
  ]) {
    const answer = await call(client, "restore_native_change", reference);
    const undone = answer.results?.[0] ?? answer;
    assert.equal(undone.status, "restored");
    assert.equal(undone.tell_owner, undefined);
    assert.deepEqual(undone.dashboard_widgets, [widget]);
  }
  assert.equal(hub.state.dashboards.at(-1).columns[0].widgets.length, 1);
});

test("an undo of a creation that did not delete the device, or may not have, does not call its widget empty", async (t) => {
  const { hub, client } = await setup(t);
  const device = await createDevice(client, {
    name: "Режим гостей 2",
    type: "Switch",
  });
  const widget = await widgetOf(hub, client, device.device.service_ref);
  const change = { change_ref: device.change_ref };
  const assertNotCalledEmpty = (answer, status) => {
    assert.equal(answer.status, status);
    assert.equal(answer.dashboard_widgets, undefined);
    assert.doesNotMatch(answer.limitations.join(" "), /dashboard_widgets/);
  };

  hub.refuseNext("accessory.delete", { code: -32603, message: "Refused" });
  await refused(client, "restore_native_change", change);
  assertNotCalledEmpty(
    await call(client, "get_native_change", change),
    "applied",
  );

  hub.loseNext("accessory.delete");
  assertNotCalledEmpty(
    await call(client, "restore_native_change", change),
    "uncertain",
  );

  const undone = await call(client, "restore_native_change", change);
  assert.equal(undone.status, "restored");
  assert.deepEqual(undone.dashboard_widgets, [widget]);
});

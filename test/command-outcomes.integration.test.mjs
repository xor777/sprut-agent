import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  COLOR_MODE,
  GROUP,
  GROUP_CHARACTERISTICS,
  LAMP_CHARACTERISTICS,
  NEW_LAMP,
} from "./fixtures/homes/kitchen-chandelier.mjs";
import {
  loadHomeFixture,
  startSimulatedHub,
} from "./support/simulated-hub.mjs";

// «Включи люстру»: what a command's answer says is what the home shows. The
// on/off of a lamp group is that of its lamps: the group shows its last
// changed lamp, and the hub passes a value the group already shows to no lamp,
// another only after its reply (2026-12-22-live-outcomes); a device that is
// offline shows its last known value.
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const homeRef = "spruthub://hub/sim-apartment-01";
const lampOn = (aId) =>
  `${homeRef}/accessory/${aId}/service/13/characteristic/${LAMP_CHARACTERISTICS.On}`;
const lampLevel = (aId) =>
  `${homeRef}/accessory/${aId}/service/13/characteristic/${LAMP_CHARACTERISTICS.Brightness}`;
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
  return { hub, client, stateDirectory };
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

const undo = (client, { group_ref: change_ref }) =>
  call(client, "restore_native_change", { change_ref });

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

// The owner's hand on a lamp; linked: false leaves the group showing what it
// did.
function setLamp(hub, aId, on, { linked = true } = {}) {
  const target = { aId, sId: 13, cId: LAMP_CHARACTERISTICS.On };
  if (linked) hub.changeByHand({ ...target, value: { boolValue: on } });
  else {
    hub.state.accessories
      .find(({ id }) => id === aId)
      .services.find(({ sId }) => sId === 13)
      .characteristics.find(({ cId }) => cId === target.cId).control.value = {
      boolValue: on,
    };
  }
}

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

test("each lamp of a group gets one write, and the group follows them", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: false }));
  const sent = await send(client, [[GROUP_ON, true]]);
  assert.equal(sent.status, "ok");
  assert.deepEqual(lampsOn(hub), [true, true, true]);
  assert.deepEqual(valueWrites(hub).sort(), LAMPS);
  hub.settle();
  assert.equal(shown(hub, GROUP.aId, GROUP_CHARACTERISTICS.On), true);
});

test("a group that shows off over lamps that are all on is written too", async (t) => {
  const { hub, client } = await setup(
    t,
    chandelier({ group: false, on: LAMPS }),
  );
  const sent = await send(client, [[GROUP_ON, true]]);
  assert.equal(sent.status, "ok", JSON.stringify(sent));
  assert.equal(shown(hub, GROUP.aId, GROUP_CHARACTERISTICS.On), true);
  await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [true, true, true]);
});

test("a lamp that missed its write is named, the call offered reaches it, and undo is complete", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: false }));
  hub.refuseNext("characteristic.update", { code: -32000, message: "busy" });
  const sent = await send(client, [[GROUP_ON, true]]);
  assert.equal(sent.status, "incomplete");
  const [group] = sent.results;
  assert.equal(group.status, "uncertain");
  assert.equal(group.lamp_group.unconfirmed.length, 1);

  const checked = await call(client, group.next.tool, group.next.arguments);
  await call(client, checked.next.tool, checked.next.arguments);
  assert.deepEqual(lampsOn(hub), [true, true, true]);
  const restored = await undo(client, sent);
  assert.equal(restored.status, "ok", JSON.stringify(restored));
  assert.deepEqual(lampsOn(hub), [false, false, false]);
});

// Whatever the group and the lamps showed, and in whatever order the call
// names them: the group is switched, the named lamp ends as asked, every item
// says so, and undo, repeated or in parts, puts each lamp back.
for (const [name, state, commands, expected] of [
  [
    "lamps that were on and off",
    { group: true, on: [42] },
    [[GROUP_ON, true]],
    [true, true, true],
  ],
  [
    "a lamp left out of «включи люстру»",
    { group: false },
    [
      [lampOn(42), false],
      [GROUP_ON, true],
    ],
    [true, false, true],
  ],
  [
    "a lamp left out while the group already shows on",
    { group: true, on: [42] },
    [
      [GROUP_ON, true],
      [lampOn(42), false],
    ],
    [true, false, true],
  ],
  [
    "a lamp named beside its group",
    { group: false },
    [
      [GROUP_ON, true],
      [lampOn(42), true],
    ],
    [true, true, true],
  ],
  [
    "a lamp that was on before both",
    { group: false, on: [42] },
    [
      [GROUP_ON, true],
      [lampOn(42), true],
    ],
    [true, true, true],
  ],
  [
    "a lamp left on by «выключи люстру»",
    { group: true, on: LAMPS },
    [
      [lampOn(41), true],
      [GROUP_ON, false],
    ],
    [true, false, false],
  ],
  [
    "every lamp with its own command",
    { group: false },
    [[GROUP_ON, true], ...LAMPS.map((aId) => [lampOn(aId), aId === 43])],
    [false, false, true],
  ],
]) {
  test(`${name}: done as asked, told so, and undone`, async (t) => {
    const { hub, client } = await setup(t, chandelier(state));
    const initial = lampsOn(hub);
    for (const order of [commands, commands.toReversed()]) {
      const sent = await send(client, order);
      hub.settle();
      assert.deepEqual(lampsOn(hub), expected);
      assert.equal(sent.status, "ok", JSON.stringify(sent));

      const { change_ref } = sent.results.findLast(
        ({ change_ref: ref }) => ref,
      );
      await call(client, "restore_native_change", { change_ref });
      hub.settle();
      const restored = await undo(client, sent);
      hub.settle();
      assert.deepEqual(lampsOn(hub), initial);
      assert.equal(restored.status, "ok", JSON.stringify(restored));
      assert.equal((await undo(client, sent)).status, "ok");
      assert.deepEqual(lampsOn(hub), initial);
    }
  });
}

test("a virtual lamp of a group stays out of its command in any order", async (t) => {
  const commands = [
    [lampOn(42), false],
    [GROUP_ON, true],
  ];
  for (const order of [commands, commands.toReversed()]) {
    const { hub, client } = await setup(t, (fixture) => {
      chandelier({ group: false })(fixture);
      for (const accessory of fixture.accessories) {
        if (LAMPS.includes(accessory.id)) accessory.virtual = true;
      }
      return fixture;
    });
    const sent = await send(client, order);
    hub.settle();
    assert.equal(sent.status, "ok", JSON.stringify(sent));
    assert.deepEqual(lampsOn(hub), [true, false, true]);
  }
});

test("undo repeated after the hub refused a lamp puts every lamp back", async (t) => {
  const { hub, client } = await setup(
    t,
    chandelier({ group: false, on: [42] }),
  );
  const sent = await send(client, [
    [GROUP_ON, true],
    [lampOn(42), false],
  ]);
  hub.settle();
  hub.refuseNext("characteristic.update", { code: -32000, message: "busy" });
  assert.equal((await undo(client, sent)).status, "incomplete");
  hub.settle();
  const restored = await undo(client, sent);
  hub.settle();
  assert.equal(restored.status, "ok", JSON.stringify(restored));
  assert.deepEqual(lampsOn(hub), [false, true, false]);
});

// The hub answers the first request of this method about the device with a
// refusal, or loses it, once armed.
async function setupWithFault(
  t,
  state,
  method,
  aId,
  { lost = false, ...hubOptions } = {},
) {
  const fault = { armed: false };
  const context = await setup(t, chandelier(state), {
    ...hubOptions,
    onRequest: ({ method: asked, params }) => {
      if (!fault.armed || asked !== method) return;
      if (!JSON.stringify(params).includes(`:${aId}`)) return;
      fault.armed = false;
      if (lost) context.hub.loseNext(method);
      else context.hub.refuseNext(method, { code: -32603, message: "busy" });
    },
  });
  return { ...context, fault };
}

test("«включи люстру, кроме второй» asked again after a lost write does not light the second", async (t) => {
  const { hub, client, fault } = await setupWithFault(
    t,
    { group: true, on: [41] },
    "characteristic.update",
    43,
    { lost: true },
  );
  const commands = [
    [GROUP_ON, true],
    [lampOn(42), false],
  ];
  fault.armed = true;
  await send(client, commands);
  assert.deepEqual(lampsOn(hub), [true, false, false]);

  const again = await send(client, commands);
  const { next } = again.results[0];
  await call(client, next.tool, next.arguments);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [true, false, true]);
});

test("undo puts back the lamps known to have been off and names the one not read before the command", async (t) => {
  const { hub, client, fault } = await setupWithFault(
    t,
    { group: true, on: [41] },
    "accessory.get",
    43,
  );
  fault.armed = true;
  const sent = await send(client, [[GROUP_ON, true]]);
  assert.equal(fault.armed, false);
  assert.deepEqual(lampsOn(hub), [true, true, true]);

  const restored = await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [true, false, true]);
  assert.equal(restored.status, "incomplete", JSON.stringify(restored));
  assert.match(JSON.stringify(restored), /Лампа люстры 3/);
});

test("undo reaches a lamp it could not read, though the others are back already", async (t) => {
  const { hub, client, fault } = await setupWithFault(
    t,
    { group: true, on: [41] },
    "accessory.get",
    43,
  );
  const sent = await send(client, [[GROUP_ON, true]]);
  setLamp(hub, 42, false);
  fault.armed = true;
  await undo(client, sent);
  assert.equal(fault.armed, false);
  hub.settle();
  assert.equal((await undo(client, sent)).status, "ok");
  assert.deepEqual(lampsOn(hub), [true, false, false]);
});

test("a command prepared while the hub did not tell its group is still judged by the lamps", async (t) => {
  const { hub, client, fault } = await setupWithFault(
    t,
    { group: true, on: [41] },
    "accessory.get",
    GROUP.aId,
  );
  fault.armed = true;
  const { change_ref } = await call(client, "prepare_native_change", {
    operation: "characteristic_value",
    target_ref: GROUP_ON,
    value: true,
    reason: "Просьба владельца",
  });
  assert.equal(fault.armed, false);
  const applied = await call(client, "apply_native_change", { change_ref });
  hub.settle();
  assert.deepEqual(lampsOn(hub), [true, true, true]);
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  await call(client, "restore_native_change", { change_ref });
  hub.settle();
  assert.deepEqual(lampsOn(hub), [true, false, false]);
});

test("a command recorded before groups kept their lamps is checked and undone by the group's value", async (t) => {
  const { hub, client, stateDirectory } = await setup(
    t,
    chandelier({ group: false }),
  );
  const sent = await send(client, [[GROUP_ON, true]]);
  hub.settle();
  const [name] = (await readdir(stateDirectory)).filter((file) =>
    file.endsWith(".json"),
  );
  const file = path.join(stateDirectory, name);
  const journal = JSON.parse(await readFile(file, "utf8"));
  for (const record of Object.values(journal.changes)) {
    delete record.lamps;
    delete record.lamp_group;
  }
  await writeFile(file, JSON.stringify(journal));

  const [{ change_ref }] = sent.results;
  const checked = await call(client, "get_native_change", { change_ref });
  assert.equal(checked.status, "applied");
  assert.equal(checked.lamp_group, undefined);
  assert.equal((await undo(client, sent)).status, "ok");
  hub.settle();
  assert.deepEqual(lampsOn(hub), [false, false, false]);
});

test("a group whose lamps the hub did not name is sent the command first and never told as done", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: false }));
  hub.refuseNext("link.list", { code: -32000, message: "busy" });
  const sent = await send(client, [
    [lampOn(42), false],
    [GROUP_ON, true],
  ]);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [true, false, true]);
  assert.equal(sent.status, "incomplete");
  const group = sent.results[1];
  assert.equal(group.status, "uncertain");
  assert.equal(group.conflict_reason, "group_lamps_unread");
  assert.equal(group.next.tool, "get_native_change");
  const later = await call(client, group.next.tool, group.next.arguments);
  assert.equal(later.status, "uncertain");
  assert.notEqual(later.next?.tool, "send_device_commands");

  // What the lamps showed before is unknown: undo leaves them and says so.
  const restored = await undo(client, sent);
  hub.settle();
  assert.equal(restored.status, "incomplete");
  assert.deepEqual(lampsOn(hub), [true, false, true]);
});

test("a level above 0 beside «выключи люстру» does not leave its lamp on", async (t) => {
  for (const on of [[], [42]]) {
    const { hub, client } = await setup(t, chandelier({ group: false, on }), {
      faults: { lampLogic: LAMPS.map((aId) => ({ aId, sId: 13 })) },
    });
    await send(client, [
      [GROUP_ON, false],
      [lampLevel(42), 60],
    ]);
    assert.deepEqual(lampsOn(hub), [false, false, false]);
  }
});

test("«включи люстру синим» lights the lamps that also get a colour", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: true, on: [41] }));
  const sent = await send(client, [
    [GROUP_ON, true],
    ...LAMPS.map((aId) => [lampLevel(aId), 60]),
  ]);
  assert.equal(sent.status, "ok", JSON.stringify(sent));
  assert.deepEqual(lampsOn(hub), [true, true, true]);
  await undo(client, sent);
  assert.deepEqual(lampsOn(hub), [true, false, false]);
});

test("a later check keeps to the lamp the owner left out, and so does the call it offers", async (t) => {
  const { hub, client } = await setup(
    t,
    chandelier({ group: true, on: [41], offline: [43] }),
  );
  const sent = await send(client, [
    [GROUP_ON, true],
    [lampOn(42), false],
  ]);
  const [group] = sent.results;
  const unconfirmed = ({ lamp_group: { unconfirmed } }) =>
    unconfirmed?.map(({ name }) => name);
  assert.deepEqual(unconfirmed(group), ["Лампа люстры 3 / Свет"]);

  hub.state.accessories.find(({ id }) => id === 43).online = true;
  setLamp(hub, 43, false);
  const later = await call(client, group.next.tool, group.next.arguments);
  assert.equal(later.status, "uncertain");
  assert.deepEqual(unconfirmed(later), ["Лампа люстры 3 / Свет"]);
  await call(client, later.next.tool, later.next.arguments);
  assert.deepEqual(lampsOn(hub), [true, false, true]);
  const done = await call(client, group.next.tool, group.next.arguments);
  assert.equal(done.status, "applied");
  assert.equal(done.lamp_group.unconfirmed, undefined);
});

// Another group, by its On and its lamps' services.
async function makeGroup(client, name, members) {
  const created = await change(client, {
    operation: "virtual_light_group",
    target_ref: homeRef,
    room_ref: `${homeRef}/room/4`,
    name,
    member_service_refs: members.map(
      (aId) => `${homeRef}/accessory/${aId}/service/13`,
    ),
  });
  assert.equal(created.status, "applied", JSON.stringify(created));
  return created.characteristics.find(({ type }) => type === "On").ref;
}

test("a group of groups reaches the lamps inside, and an inner group may be left out", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: true, on: [41] }));
  const outer = await makeGroup(client, "Вся кухня", [GROUP.aId, NEW_LAMP]);
  const all = [...LAMPS, NEW_LAMP];

  const lit = await send(client, [[outer, true]]);
  assert.equal(lit.status, "ok", JSON.stringify(lit));
  assert.deepEqual(lampsOn(hub, all), [true, true, true, true]);
  assert.equal(lit.results[0].lamp_group.confirmed, 4);
  assert.equal((await undo(client, lit)).status, "ok");
  hub.settle();
  assert.deepEqual(lampsOn(hub, all), [true, false, false, false]);

  const apart = await send(client, [
    [GROUP_ON, false],
    [outer, true],
  ]);
  assert.equal(apart.status, "ok", JSON.stringify(apart));
  assert.deepEqual(lampsOn(hub, all), [false, false, false, true]);
});

test("a lamp of two groups gets one write, and undo of both puts every lamp back", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: false }));
  const other = await makeGroup(client, "Две лампы", [42, NEW_LAMP]);
  const all = [...LAMPS, NEW_LAMP];
  const sent = await send(client, [
    [GROUP_ON, true],
    [other, true],
    [lampOn(42), true],
  ]);
  assert.equal(sent.status, "ok", JSON.stringify(sent));
  const restored = await undo(client, sent);
  assert.deepEqual(lampsOn(hub, all), [false, false, false, false]);
  assert.equal(restored.status, "ok", JSON.stringify(restored));

  // Asked for opposite values, the lamp they share goes with the later one.
  const apart = await send(client, [
    [GROUP_ON, true],
    [other, false],
  ]);
  assert.equal(apart.status, "ok", JSON.stringify(apart));
  assert.deepEqual(lampsOn(hub, all), [true, false, true, false]);
  await undo(client, apart);
  assert.deepEqual(lampsOn(hub, all), [false, false, false, false]);

  // Both groups show on while the lamp they share is off.
  for (const aId of [41, 42, 43, NEW_LAMP]) setLamp(hub, aId, aId !== 42);
  const from = valueWrites(hub).length;
  assert.equal(
    (
      await send(client, [
        [GROUP_ON, true],
        [other, true],
      ])
    ).status,
    "ok",
  );
  const direct = valueWrites(hub).slice(from);
  assert.deepEqual(lampsOn(hub, all), [true, true, true, true]);
  assert.equal(direct.filter((aId) => aId === 42).length, 1);
});

test("a fresh check of a group says what its lamps show now", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: false }));
  const sent = await send(client, [[GROUP_ON, true]]);
  setLamp(hub, 42, false);
  setLamp(hub, 43, false);
  setLamp(hub, 43, true);
  const later = await call(client, "get_native_change", {
    change_ref: sent.results[0].change_ref,
  });
  assert.equal(later.lamp_group.confirmed, 2);
  assert.match(later.lamp_group.unconfirmed[0].name, /Лампа люстры 2/);
});

test("undo turns off the lamps still on after the owner turned one off", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: false }));
  const sent = await send(client, [[GROUP_ON, true]]);
  // The group now shows off, as before the call.
  setLamp(hub, 43, false);
  const restored = await undo(client, sent);
  assert.deepEqual(lampsOn(hub), [false, false, false]);
  assert.equal(restored.status, "ok", JSON.stringify(restored));
});

test("undo names a lamp that stayed as it was", async (t) => {
  let hub;
  let stubborn = false;
  const started = await setup(t, chandelier({ group: false }), {
    onRequest: ({ method, params }) => {
      if (
        stubborn &&
        method === "accessory.get" &&
        params.accessory.get.id === 43
      ) {
        setLamp(hub, 43, true, { linked: false });
      }
    },
  });
  hub = started.hub;
  const { client } = started;
  const sent = await send(client, [[GROUP_ON, true]]);
  stubborn = true;
  const restored = await undo(client, sent);
  assert.equal(restored.status, "incomplete");
  assert.equal(restored.results[0].status, "uncertain");
  assert.match(restored.results[0].message, /Лампа люстры 3/);
  const record = await call(client, "get_native_change", {
    change_ref: sent.results[0].change_ref,
  });
  assert.equal(record.status, "uncertain");
  assert.equal(record.lamp_group.unconfirmed.length, 1);

  stubborn = false;
  await call(client, record.next.tool, record.next.arguments);
  assert.deepEqual(lampsOn(hub), [false, false, false]);
  const done = await call(client, "get_native_change", {
    change_ref: sent.results[0].change_ref,
  });
  assert.equal(done.status, "restored");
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
  const { hub, client } = await setup(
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

  // The dead lamp does not keep the rest from being put back, and is named.
  const restored = await undo(client, sent);
  assert.equal(restored.status, "incomplete");
  assert.match(restored.results[0].message, /Лампа люстры 3/);
  assert.deepEqual(lampsOn(hub).slice(0, 2), [false, false]);
});

const lampValues = (hub, type) =>
  LAMPS.map((aId) => shown(hub, aId, LAMP_CHARACTERISTICS[type]));
const LAMP_LOGIC = {
  faults: { lampLogic: LAMPS.map((aId) => ({ aId, sId: 13 })) },
};

// The chandelier's lamps, online, each with its own level.
function levels(values, state = { group: true, on: LAMPS }) {
  return (fixture) => {
    chandelier(state)(fixture);
    for (const [index, aId] of LAMPS.entries()) {
      for (const [type, value] of Object.entries(values)) {
        fixtureCharacteristic(fixture, aId, type).value = value[index];
      }
    }
    return fixture;
  };
}

// The group shows 80% and 370 already, so the hub would tell its lamps
// nothing.
for (const [type, value, own] of [
  ["Brightness", 80, [80, 20, 55]],
  ["ColorTemperature", 370, [370, 200, 300]],
]) {
  test(`a ${type} the group already shows reaches every lamp, and undo gives each its own back`, async (t) => {
    const { hub, client } = await setup(t, levels({ [type]: own }), LAMP_LOGIC);
    const sent = await send(client, [[groupOf(type), value]]);
    hub.settle();
    assert.equal(sent.status, "ok", JSON.stringify(sent));
    assert.equal(sent.results[0].restore_supported, true);
    assert.deepEqual(lampValues(hub, type), [value, value, value]);

    const restored = await undo(client, sent);
    hub.settle();
    assert.equal(restored.status, "ok", JSON.stringify(restored));
    assert.deepEqual(lampValues(hub, type), own);
    assert.deepEqual(lampsOn(hub), [true, true, true]);
  });
}

test("«люстру на 30%, вторую на 70, третью выключи» gives each lamp what was asked, and undo what it had", async (t) => {
  const own = [80, 20, 55];
  const { hub, client } = await setup(
    t,
    levels({ Brightness: own }),
    LAMP_LOGIC,
  );
  const sent = await send(client, [
    [lampLevel(42), 70],
    [lampOn(43), false],
    [groupOf("Brightness"), 30],
  ]);
  hub.settle();
  assert.equal(sent.status, "ok", JSON.stringify(sent));
  assert.deepEqual(lampValues(hub, "Brightness"), [30, 70, 30]);
  assert.deepEqual(lampsOn(hub), [true, true, false]);

  const restored = await undo(client, sent);
  hub.settle();
  assert.equal(restored.status, "ok", JSON.stringify(restored));
  assert.deepEqual(lampValues(hub, "Brightness"), own);
  assert.deepEqual(lampsOn(hub), [true, true, true]);
});

test("«включи люстру на 40%, кроме второй» leaves the second lamp as it was", async (t) => {
  const { hub, client } = await setup(
    t,
    chandelier({ group: false }),
    LAMP_LOGIC,
  );
  const sent = await send(client, [
    [GROUP_ON, true],
    [groupOf("Brightness"), 40],
    [lampOn(42), false],
  ]);
  hub.settle();
  assert.equal(sent.status, "ok", JSON.stringify(sent));
  assert.deepEqual(lampsOn(hub), [true, false, true]);
  assert.deepEqual(lampValues(hub, "Brightness"), [40, 80, 40]);
  await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [false, false, false]);
});

const leftLamps = ({ results }) =>
  results.flatMap(({ levels_left: left = [] }) => left.map(({ name }) => name));

test("undo of a group's brightness turns off the lamps it lit and dims back the one that was on", async (t) => {
  const { hub, client } = await setup(
    t,
    chandelier({ group: false, on: [42] }),
    LAMP_LOGIC,
  );
  const sent = await send(client, [[groupOf("Brightness"), 30]]);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [true, true, true]);

  const restored = await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [false, true, false]);
  assert.deepEqual(lampValues(hub, "Brightness"), [30, 80, 30]);
  // The level of a lamp that is off cannot be written without lighting it.
  assert.equal(restored.status, "incomplete", JSON.stringify(restored));
  assert.deepEqual(leftLamps(restored), [
    "Лампа люстры 1 / Свет",
    "Лампа люстры 3 / Свет",
  ]);

  // On again, they are the owner's: undoing again leaves them on and puts
  // back what they had.
  for (const aId of [41, 43]) setLamp(hub, aId, true);
  const again = await undo(client, sent);
  hub.settle();
  assert.equal(again.status, "ok", JSON.stringify(again));
  assert.deepEqual(lampsOn(hub), [true, true, true]);
  assert.deepEqual(lampValues(hub, "Brightness"), [80, 80, 80]);
});

test("undo of a group's brightness does not light the lamp the owner has turned off since", async (t) => {
  const own = [80, 20, 55];
  const { hub, client } = await setup(
    t,
    levels({ Brightness: own }),
    LAMP_LOGIC,
  );
  const sent = await send(client, [[groupOf("Brightness"), 30]]);
  hub.settle();
  setLamp(hub, 41, false);

  const restored = await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [false, true, true]);
  assert.deepEqual(lampValues(hub, "Brightness"), [30, 20, 55]);
  assert.deepEqual(leftLamps(restored), ["Лампа люстры 1 / Свет"]);
});

// Every lamp shines by the color control of this mode: 1 is Hue and
// Saturation, 2 ColorTemperature.
const COLORS = {
  ColorTemperature: [370, 200, 300],
  Hue: [30, 300, 120],
  Saturation: [100, 100, 100],
};
function shining(mode, values = COLORS) {
  return (fixture) => {
    levels(values)(fixture);
    for (const aId of LAMPS) {
      fixtureCharacteristic(fixture, aId, "C_ColorMode").value = mode;
    }
    return fixture;
  };
}
// What each lamp shines by and at; it also keeps the other control's values.
const light = (hub) =>
  LAMPS.map((aId) => {
    const mode = shown(hub, aId, COLOR_MODE);
    const types = mode === 1 ? ["Hue", "Saturation"] : ["ColorTemperature"];
    return [
      mode,
      ...types.map((type) => shown(hub, aId, LAMP_CHARACTERISTICS[type])),
    ];
  });
const lampColor = (aId, type) =>
  `${homeRef}/accessory/${aId}/service/13/characteristic/${LAMP_CHARACTERISTICS[type]}`;
const byHand = (hub, aId, type, value) =>
  hub.changeByHand({
    aId,
    sId: 13,
    cId: LAMP_CHARACTERISTICS[type],
    value: { [type === "Hue" ? "doubleValue" : "intValue"]: value },
  });
// The hub loses the write of this value to a lamp, or only its answer.
function loseWrite(hub, aId, type, { applied = false } = {}) {
  hub.state.faults.droppedReply.push({
    method: "characteristic.update",
    aId,
    cId: LAMP_CHARACTERISTICS[type],
    remaining: 1,
    applied,
  });
}

// A lamp keeps the values of the control it does not shine by, so the values
// alone do not bring the former light back.
for (const [name, mode, commands] of [
  [
    "«сделай люстру синей» over a warm white",
    2,
    [
      ["Hue", 240],
      ["Saturation", 100],
    ],
  ],
  ["«сделай люстру теплее» over a color", 1, [["ColorTemperature", 400]]],
]) {
  test(`${name} is undone to the light it had`, async (t) => {
    const { hub, client } = await setup(t, shining(mode), LAMP_LOGIC);
    const before = light(hub);
    const sent = await send(
      client,
      commands.map(([type, value]) => [groupOf(type), value]),
    );
    hub.settle();
    assert.equal(sent.status, "ok", JSON.stringify(sent));
    assert.deepEqual(
      light(hub).map(([shinesBy]) => shinesBy),
      LAMPS.map(() => 3 - mode),
    );

    const restored = await undo(client, sent);
    hub.settle();
    assert.equal(restored.status, "ok", JSON.stringify(restored));
    assert.deepEqual(light(hub), before);
  });
}

test("a color undo the hub lost for a lamp is finished by undoing again", async (t) => {
  for (const target of [groupOf("Hue"), lampColor(41, "Hue")]) {
    const { hub, client } = await setup(t, shining(2), LAMP_LOGIC);
    const before = light(hub);
    const sent = await send(client, [[target, 240]]);
    hub.settle();
    loseWrite(hub, 41, "ColorTemperature");
    const first = await undo(client, sent);
    hub.settle();
    assert.equal(first.status, "incomplete", JSON.stringify(first));
    const again = await undo(client, sent);
    hub.settle();
    assert.equal(again.status, "ok", JSON.stringify(again));
    assert.deepEqual(light(hub), before);
  }
});

test("a color a lamp keeps but does not shine by is not taken for a color it got", async (t) => {
  const { hub, client } = await setup(
    t,
    shining(2, { ...COLORS, Hue: [30, 30, 30] }),
    LAMP_LOGIC,
  );
  loseWrite(hub, 42, "Hue");
  const sent = await send(client, [[groupOf("Hue"), 30]]);
  assert.equal(sent.status, "incomplete", JSON.stringify(sent));
  assert.deepEqual(
    sent.results[0].lamp_group.unconfirmed.map(({ name }) => name),
    ["Лампа люстры 2 / Свет"],
  );
});

test("undo brings back the white of the lamps that took a color, though one lamp missed it", async (t) => {
  // Two lamps keep the saturation asked for, so only their light changes.
  const { hub, client } = await setup(
    t,
    shining(2, { ...COLORS, Saturation: [60, 60, 100] }),
    LAMP_LOGIC,
  );
  const before = light(hub);
  loseWrite(hub, 43, "Saturation");
  const sent = await send(client, [[groupOf("Saturation"), 60]]);
  hub.settle();
  assert.equal(sent.status, "incomplete", JSON.stringify(sent));
  await undo(client, sent);
  hub.settle();
  assert.deepEqual(light(hub), before);
});

test("«люстру синей, а вторую тёплой» gives each lamp only its own color", async (t) => {
  const { hub, client } = await setup(t, shining(2), LAMP_LOGIC);
  const before = light(hub);
  const sent = await send(client, [
    [lampColor(42, "ColorTemperature"), 400],
    [groupOf("Hue"), 240],
    [groupOf("Saturation"), 60],
  ]);
  hub.settle();
  assert.equal(sent.status, "ok", JSON.stringify(sent));
  assert.deepEqual(light(hub), [
    [1, 240, 60],
    [2, 400],
    [1, 240, 60],
  ]);
  const restored = await undo(client, sent);
  hub.settle();
  assert.equal(restored.status, "ok", JSON.stringify(restored));
  assert.deepEqual(light(hub), before);
});

test("the color of a lamp undo left off can be put back once it is on", async (t) => {
  const { hub, client } = await setup(t, shining(2), LAMP_LOGIC);
  const before = light(hub);
  const sent = await send(client, [
    [groupOf("Hue"), 240],
    [groupOf("Saturation"), 60],
  ]);
  hub.settle();
  setLamp(hub, 41, false);
  assert.deepEqual(leftLamps(await undo(client, sent)), [
    "Лампа люстры 1 / Свет",
    "Лампа люстры 1 / Свет",
  ]);
  hub.settle();
  setLamp(hub, 41, true);
  const again = await undo(client, sent);
  hub.settle();
  assert.equal(again.status, "ok", JSON.stringify(again));
  assert.deepEqual(light(hub), before);
});

test("a group's undo that lost a lamp is finished by undoing again, also when the group showed the value asked for", async (t) => {
  const own = [80, 20, 55];
  const { hub, client } = await setup(
    t,
    levels({ Brightness: own }),
    LAMP_LOGIC,
  );
  const sent = await send(client, [[groupOf("Brightness"), 80]]);
  loseWrite(hub, 42, "Brightness");
  const first = await undo(client, sent);
  assert.equal(first.status, "incomplete", JSON.stringify(first));
  const again = await undo(client, sent);
  hub.settle();
  assert.equal(again.status, "ok", JSON.stringify(again));
  assert.deepEqual(lampValues(hub, "Brightness"), own);
});

// What a result offers, as an agent follows it: the check first, then what
// the check offers.
async function follow(hub, client, { next }) {
  for (let step = 0; next && step < 3; step += 1) {
    const answer = await call(client, next.tool, next.arguments);
    hub.settle();
    next = answer.next ?? answer.results?.[0].next;
  }
}

// A command to lamp 41 whose answer and read back both fail.
async function sendUnread(hub, client, wanted) {
  loseWrite(hub, 41, "Brightness", { applied: true });
  const sending = send(client, [wanted]);
  while (!valueWrites(hub).includes(41)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  hub.refuseNext("accessory.get", { code: -32603, message: "busy" });
  return sending;
}

test("a lamp turned off after a command nobody could check is not lit by its undo", async (t) => {
  const { hub, client } = await setup(t, levels({ Brightness: [80, 20, 55] }), {
    faults: { ...LAMP_LOGIC.faults, droppedReply: [] },
  });
  const sent = await sendUnread(hub, client, [lampLevel(41), 30]);
  assert.equal(sent.results[0].status, "uncertain", JSON.stringify(sent));

  setLamp(hub, 41, false);
  const restored = await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [false, true, true]);
  assert.equal(restored.status, "incomplete", JSON.stringify(restored));
});

test("a lamp lit by a level nobody could check is turned off by its undo", async (t) => {
  const { hub, client } = await setup(t, chandelier({ group: false }), {
    faults: { ...LAMP_LOGIC.faults, droppedReply: [] },
  });
  const sent = await sendUnread(hub, client, [lampLevel(41), 30]);
  assert.equal(shown(hub, 41, LAMP_CHARACTERISTICS.On), true);
  await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [false, false, false]);
});

test("a second undo touches only the lamps the first left off", async (t) => {
  const { hub, client } = await setup(
    t,
    levels({ Brightness: [80, 20, 55] }),
    LAMP_LOGIC,
  );
  const sent = await send(client, [[groupOf("Brightness"), 30]]);
  hub.settle();
  setLamp(hub, 41, false);
  await undo(client, sent);
  hub.settle();
  byHand(hub, 42, "Brightness", 30);
  setLamp(hub, 41, true);
  await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampValues(hub, "Brightness"), [80, 30, 55]);
});

test("a color the owner picks after the agent's stays, though the lamp kept it before", async (t) => {
  const { hub, client } = await setup(t, shining(2), LAMP_LOGIC);
  const sent = await send(client, [[lampColor(41, "Hue"), 240]]);
  byHand(hub, 41, "Hue", 30);
  await undo(client, sent);
  hub.settle();
  assert.deepEqual(light(hub)[0], [1, 30, 100]);
});

// The owner has picked the light of a lamp since the command: it stays, the
// other lamps get theirs back, and a repeat neither writes nor waits.
for (const [name, mode, commands, picked, after] of [
  [
    "white over the agent's blue",
    1,
    [["Hue", 240]],
    ["ColorTemperature", 330],
    [2, 330],
  ],
  [
    "another hue of the agent's blue",
    2,
    [
      ["Hue", 240],
      ["Saturation", 60],
    ],
    ["Hue", 120],
    [1, 120, 60],
  ],
]) {
  for (const isGroup of [false, true]) {
    test(`${name}, picked by the owner on ${isGroup ? "one lamp of the group" : "the lamp"}, stays after undo`, async (t) => {
      const { hub, client } = await setup(t, shining(mode), LAMP_LOGIC);
      const before = light(hub);
      const sent = await send(
        client,
        commands.map(([type, value]) => [
          isGroup ? groupOf(type) : lampColor(42, type),
          value,
        ]),
      );
      hub.settle();
      byHand(hub, 42, ...picked);

      const restored = await undo(client, sent);
      hub.settle();
      assert.deepEqual(light(hub), [before[0], after, before[2]]);
      assert.equal(restored.status, "incomplete", JSON.stringify(restored));
      assert.equal(restored.summary.uncertain, 0, JSON.stringify(restored));
      for (const item of restored.results) {
        assert.deepEqual(
          isGroup
            ? item.lamps_kept.map(({ name, reason }) => [name, reason])
            : [item.status, item.reason],
          isGroup
            ? [["Лампа люстры 2 / Свет", "changed_since"]]
            : ["skipped", "changed_since"],
        );
      }

      const writes = valueWrites(hub).length;
      const again = await undo(client, sent);
      hub.settle();
      assert.equal(again.summary.uncertain, 0, JSON.stringify(again));
      assert.equal(valueWrites(hub).length, writes);
    });
  }
}

test("a paler shade the agent set later is undone first, then the white comes back", async (t) => {
  const { hub, client } = await setup(t, shining(2), LAMP_LOGIC);
  const before = light(hub);
  const blue = await send(client, [
    [groupOf("Hue"), 240],
    [groupOf("Saturation"), 90],
  ]);
  const paler = await send(client, [[groupOf("Saturation"), 40]]);
  hub.settle();
  const held = await undo(client, blue);
  hub.settle();
  assert.deepEqual(
    held.results.map(({ reason, later_change_ref: ref }) => [reason, ref]),
    held.results.map(() => ["later_change", paler.results[0].change_ref]),
  );
  await undo(client, paler);
  hub.settle();
  await undo(client, blue);
  hub.settle();
  assert.deepEqual(light(hub), before);
});

// A lamp the undo has put back is the owner's again, though the undo is not
// complete yet: its repeat goes on with the others only.
for (const [name, state, target, value, touch, after] of [
  [
    "switched on again",
    { group: false },
    "Brightness",
    30,
    (hub) => setLamp(hub, 41, true),
    [true, false, false],
  ],
  [
    "switched on again after «включи люстру»",
    { group: false },
    "On",
    true,
    (hub) => setLamp(hub, 41, true),
    [true, false, false],
  ],
  [
    "set to the agent's level",
    { group: true, on: LAMPS },
    "Brightness",
    30,
    (hub) => byHand(hub, 41, "Brightness", 30),
    [true, true, true],
  ],
]) {
  test(`a lamp already put back and ${name} stays so when the undo is finished`, async (t) => {
    const { hub, client } = await setup(
      t,
      levels({ Brightness: [80, 20, 55] }, state),
      LAMP_LOGIC,
    );
    const sent = await send(client, [[groupOf(target), value]]);
    hub.settle();
    loseWrite(hub, 42, state.group ? "Brightness" : "On");
    const first = await undo(client, sent);
    hub.settle();
    assert.equal(first.status, "incomplete", JSON.stringify(first));
    touch(hub);
    const own = lampValues(hub, "Brightness")[0];

    const again = await undo(client, sent);
    hub.settle();
    assert.deepEqual(lampsOn(hub), after);
    assert.equal(again.summary.uncertain, 0, JSON.stringify(again));
    if (state.group) {
      assert.deepEqual(lampValues(hub, "Brightness"), [own, 20, 55]);
    }
  });
}

test("a lamp the owner has set since stays on, the rest of the group goes off, and that settles the undo", async (t) => {
  const { hub, client } = await setup(
    t,
    chandelier({ group: false }),
    LAMP_LOGIC,
  );
  const sent = await send(client, [[groupOf("Brightness"), 30]]);
  hub.settle();
  byHand(hub, 42, "Brightness", 70);
  const restored = await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [false, true, false]);
  assert.equal(
    restored.results[0].status,
    "restored",
    JSON.stringify(restored),
  );
  assert.equal(restored.results[0].lamps_kept[0].reason, "changed_since");
  assert.equal(restored.results[0].lamps_kept[0].observed_value, 70);

  setLamp(hub, 41, true);
  await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [true, true, false]);
  assert.deepEqual(lampValues(hub, "Brightness").slice(0, 2), [80, 70]);
});

test("a lamp lit at the level it had is turned off by undo, though another lamp missed the level", async (t) => {
  const { hub, client } = await setup(
    t,
    levels({ Brightness: [20, 80, 80] }, { group: false, on: [41] }),
    LAMP_LOGIC,
  );
  loseWrite(hub, 41, "Brightness");
  const sent = await send(client, [[groupOf("Brightness"), 80]]);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [true, true, true]);
  await undo(client, sent);
  hub.settle();
  assert.deepEqual(lampsOn(hub), [true, false, false]);
});

for (const type of ["Brightness", "On"]) {
  test(`undo of a group's ${type} names the lamp whose light before was not read, and settles`, async (t) => {
    const { hub, client, fault } = await setupWithFault(
      t,
      { group: false },
      "accessory.get",
      42,
      LAMP_LOGIC,
    );
    fault.armed = true;
    const sent = await send(client, [
      [groupOf(type), type === "On" ? true : 30],
    ]);
    assert.equal(fault.armed, false);
    hub.settle();
    assert.deepEqual(lampsOn(hub), [true, true, true]);
    for (const attempt of ["first", "repeat"]) {
      const restored = await undo(client, sent);
      hub.settle();
      assert.deepEqual(lampsOn(hub), [false, true, false]);
      const [item] = restored.results;
      assert.equal(restored.status, "incomplete", JSON.stringify(restored));
      assert.equal(
        item.status,
        "restored",
        `${attempt} ${JSON.stringify(item)}`,
      );
      assert.deepEqual(
        item.lamps_kept.map(({ name, reason }) => [name, reason]),
        [["Лампа люстры 2 / Свет", "former_value_unknown"]],
      );
    }
  });
}

test("undo brings back the white of a lamp that took only the second half of a color", async (t) => {
  const { hub, client } = await setup(t, shining(2), LAMP_LOGIC);
  const before = light(hub);
  loseWrite(hub, 41, "Hue");
  const sent = await send(client, [
    [lampColor(41, "Hue"), 240],
    [lampColor(41, "Saturation"), 60],
  ]);
  hub.settle();
  await undo(client, sent);
  hub.settle();
  assert.deepEqual(light(hub), before);
});

test("a lamp left in a color it kept before is still told as left", async (t) => {
  const { hub, client } = await setup(t, shining(2), LAMP_LOGIC);
  const sent = await send(client, [[lampColor(41, "Hue"), 30]]);
  setLamp(hub, 41, false);
  const restored = await undo(client, sent);
  assert.equal(restored.status, "incomplete", JSON.stringify(restored));
});

test("a prepared command is undone to the light the lamp had when it was applied", async (t) => {
  const { hub, client } = await setup(t, shining(2), LAMP_LOGIC);
  const prepared = await call(client, "prepare_native_change", {
    operation: "characteristic_value",
    target_ref: groupOf("Hue"),
    value: 240,
    reason: "Синий",
  });
  byHand(hub, 41, "ColorTemperature", 250);
  await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  hub.settle();
  assert.equal(light(hub)[0][0], 1);
  await call(client, "restore_native_change", {
    change_ref: prepared.change_ref,
  });
  hub.settle();
  assert.deepEqual(light(hub)[0], [2, 250]);
});

test("a level sent again beside the lamp's off is not offered in a way that lights it", async (t) => {
  for (const [target, off] of [
    [groupOf("Brightness"), GROUP_ON],
    [lampLevel(42), lampOn(42)],
  ]) {
    const { hub, client } = await setup(
      t,
      levels({ Brightness: [80, 20, 55] }),
      LAMP_LOGIC,
    );
    loseWrite(hub, 42, "Brightness");
    await send(client, [[target, 30]]);
    const sent = await send(client, [
      [target, 30],
      [off, false],
    ]);
    hub.settle();
    await follow(hub, client, sent.results[0]);
    assert.equal(shown(hub, 42, LAMP_CHARACTERISTICS.On), false);
  }
});

test("the call offered for a lamp that missed a level does not light the lamp the owner asked off", async (t) => {
  const { hub, client } = await setup(
    t,
    levels({ Brightness: [80, 20, 55] }),
    LAMP_LOGIC,
  );
  loseWrite(hub, 42, "Brightness");
  const sent = await send(client, [
    [groupOf("Brightness"), 30],
    [lampOn(42), false],
  ]);
  hub.settle();
  const [group] = sent.results;
  assert.equal(group.status, "uncertain", JSON.stringify(sent));
  assert.deepEqual(
    group.lamp_group.unconfirmed.map(({ name }) => name),
    ["Лампа люстры 2 / Свет"],
  );
  await follow(hub, client, group);
  assert.deepEqual(lampsOn(hub), [true, false, true]);
});

test("a level left out because the call turns the lamps off is not told as theirs", async (t) => {
  // The group shows 30, its lamps are at 80.
  const { hub, client } = await setup(
    t,
    (fixture) => {
      chandelier({ group: false })(fixture);
      fixtureCharacteristic(fixture, GROUP.aId, "Brightness").value = 30;
      return fixture;
    },
    LAMP_LOGIC,
  );
  const sent = await send(client, [
    [GROUP_ON, false],
    [groupOf("Brightness"), 30],
  ]);
  hub.settle();
  assert.equal(sent.results[1].status, "not_sent", JSON.stringify(sent));
  assert.deepEqual(lampValues(hub, "Brightness"), [80, 80, 80]);
  assert.deepEqual(lampsOn(hub), [false, false, false]);
});

test("undo of a prepared brightness turns off the lamps it lit", async (t) => {
  for (const [target, on] of [
    [groupOf("Brightness"), [42]],
    [lampLevel(41), []],
  ]) {
    const { hub, client } = await setup(
      t,
      chandelier({ group: false, on }),
      LAMP_LOGIC,
    );
    const applied = await change(client, {
      operation: "characteristic_value",
      target_ref: target,
      value: 30,
    });
    hub.settle();
    assert.equal(applied.status, "applied", JSON.stringify(applied));
    assert.equal(shown(hub, 41, LAMP_CHARACTERISTICS.On), true);

    const restored = await call(client, "restore_native_change", {
      change_ref: applied.change_ref,
    });
    hub.settle();
    assert.equal(restored.status, "restored", JSON.stringify(restored));
    assert.deepEqual(lampsOn(hub), [false, on.includes(42), false]);
    assert.equal(shown(hub, 42, LAMP_CHARACTERISTICS.Brightness), 80);

    // On again one after another, they are the owner's: they stay on.
    for (const aId of target === lampLevel(41) ? [41] : [41, 43]) {
      setLamp(hub, aId, true);
      await call(client, "restore_native_change", {
        change_ref: applied.change_ref,
      });
      hub.settle();
      assert.equal(shown(hub, aId, LAMP_CHARACTERISTICS.On), true);
      assert.equal(shown(hub, aId, LAMP_CHARACTERISTICS.Brightness), 80);
    }
  }
});

test("a single prepared command to a group shows its lamps, reaches each and is undone", async (t) => {
  const { hub, client } = await setup(
    t,
    chandelier({ group: false, on: [42] }),
  );
  const args = {
    operation: "characteristic_value",
    target_ref: GROUP_ON,
    value: true,
    reason: "Просьба владельца",
  };
  const prepared = await call(client, "prepare_native_change", args);
  assert.deepEqual(
    prepared.lamp_group.before.map(({ observed_value }) => observed_value),
    [false, true, false],
  );
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  hub.settle();
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.deepEqual(lampsOn(hub), [true, true, true]);
  const restored = await call(client, "restore_native_change", {
    change_ref: prepared.change_ref,
  });
  hub.settle();
  assert.equal(restored.status, "restored");
  assert.deepEqual(lampsOn(hub), [false, true, false]);

  // A lamp switched by hand after the preparation is a conflict.
  const { change_ref } = await call(client, "prepare_native_change", args);
  setLamp(hub, 41, true);
  const conflict = await call(client, "apply_native_change", { change_ref });
  assert.equal(conflict.conflict_reason, "baseline_changed");
  assert.deepEqual(lampsOn(hub), [true, true, false]);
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

test("an offline thermostat already showing the asked setpoint is still sent it", async (t) => {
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
  assert.equal(sent.results[0].sent, true);
  assert.equal(sent.results[0].warning.code, "device_offline");
  const applied = await change(client, {
    operation: "characteristic_value",
    target_ref: target.ref,
    value: target.value,
  });
  assert.equal(applied.status, "uncertain");
  assert.equal(applied.warnings[0].code, "device_offline");
  assert.equal(valueWrites(hub).length, 2);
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

test("a caption the owner gave the tile since is not offered to be overwritten", async (t) => {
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
  hub.state.accessories
    .find(({ id }) => id === NEW_LAMP)
    .services.find(({ sId }) => sId === 13).name = "Ночник";
  const later = await call(client, "get_native_change", {
    change_ref: renamed.change_ref,
  });
  assert.equal(later.status, "applied");
  assert.deepEqual(
    later.tiles.map(({ name }) => name),
    ["Ночник"],
  );
  assert.equal(later.next, undefined);
});

test("a room name that becomes another room's once cleaned is warned about", async (t) => {
  const { hub, client } = await setup(t);
  const [room, other] = hub.state.rooms.filter(({ id }) => id > 0);
  const prepared = await call(client, "prepare_native_change", {
    operation: "room_name",
    target_ref: `${homeRef}/room/${room.id}`,
    value: `${other.name}!`,
    reason: "Переименовать",
  });
  assert.equal(prepared.warnings?.[0].code, "room_name_in_use");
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

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  loadHomeFixture,
  startSimulatedHub,
} from "./support/simulated-hub.mjs";

// A client that can put a question to the owner (the Telegram bot) turns on
// SPRUT_CONFIRM_DELETIONS: apply_native_change then asks through that client
// before a deletion that breaks something else, whatever the model said.
// What counts is the hub: nothing is gone without the owner's yes.
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const HOME_REF = "spruthub://hub/sim-apartment-01";
const NIGHT = "5"; // «Ночной режим», run by RUNNER
const STUDY_OFF = "8"; // nothing depends on it
const RUNNER = "23";
const LEAK_ACC = 60;
const LEAK_CHILD = "00158d0001a2b3c4";
const LEAK_WINDOW = `Controller/zigbee_1/Child/${LEAK_CHILD}/`;
const OLD_LAMP = 70;
const NEW_LAMP = 71;
const LAMP_GROUP = 72;
const EVENING = "80";
const TEMPLATE_REF = `${HOME_REF}/catalog/INTERNAL/zigbee/${encodeURIComponent("/1.json")}`;
const TELEGRAM_WINDOW = "Notification/telegram_1/";
const LEAK_WINDOW_REF = `${HOME_REF}/window/${encodeURIComponent(LEAK_WINDOW)}`;
const LAMP_SERVICE_REF = `${HOME_REF}/accessory/16/service/13`;
const LAMP_ON_REF = `${LAMP_SERVICE_REF}/characteristic/14`;

function button(key, name, inputType, validValues) {
  return {
    key,
    name,
    type: "GenericBoolean",
    inputType,
    parent: "",
    read: true,
    write: true,
    disabled: false,
    visible: true,
    value: { boolValue: true },
    ...(validValues ? { validValues } : {}),
  };
}

function runnerOf(index, name, target) {
  return {
    index,
    name,
    type: "BLOCK",
    active: true,
    data: { targets: [{ type: "scenario", index: target, mode: "FIRE" }] },
  };
}

function setsLeakSensor(index, name) {
  return {
    index,
    name,
    type: "BLOCK",
    active: true,
    data: {
      targets: [
        {
          type: "service",
          aId: LEAK_ACC,
          sId: 13,
          hs: "Outlet",
          characteristics: [{ type: "set", cId: 15, hc: "On", value: "true" }],
        },
      ],
    },
  };
}

function setsLamp(aId) {
  return {
    targets: [
      {
        type: "service",
        aId,
        sId: 13,
        hs: "Lightbulb",
        characteristics: [{ type: "set", cId: 15, hc: "On", value: "true" }],
      },
    ],
  };
}

function lamp(id, name, extra) {
  return {
    id,
    roomId: 5,
    name,
    ...extra,
    services: [
      {
        sId: 13,
        type: "Lightbulb",
        name,
        characteristics: [
          { cId: 14, type: "Name", value: name },
          { cId: 15, type: "On", value: false },
          { cId: 16, type: "Brightness", value: 50 },
        ],
      },
    ],
  };
}

// A lamp off the network and the new one bought for its place: a group and
// a scene still hold the old one. Each has the hub's own LightbulbControl.
function withOldLamp(fixture) {
  const zigbee = (deviceId, online) => ({
    online,
    virtual: false,
    manufacturer: "IKEA",
    extensionKey: "Controller:zigbee_1",
    deviceId,
  });
  fixture.accessories.push(
    lamp(OLD_LAMP, "Старая лампа", zigbee("old", false)),
    lamp(NEW_LAMP, "Новая лампа", zigbee("new", true)),
    lamp(LAMP_GROUP, "Свет в спальне", { online: true, virtual: true }),
  );
  fixture.links = [
    ...(fixture.links ?? []),
    ...[15, 16].map((cId) => ({
      aId: LAMP_GROUP,
      sId: 13,
      cId,
      tAId: OLD_LAMP,
      tSId: 13,
      tCId: cId,
    })),
  ];
  fixture.scenarios.push({
    index: EVENING,
    name: "Вечер",
    type: "BLOCK",
    active: true,
    data: setsLamp(OLD_LAMP),
  });
  fixture.logics = [
    ...(fixture.logics ?? []),
    ...[OLD_LAMP, NEW_LAMP, LAMP_GROUP].map((aId) => ({
      aId,
      sId: 13,
      type: "LightbulbControl",
      active: true,
    })),
  ];
}

function deviceWindow(windowKey, name, cards) {
  return {
    windowKey,
    label: { text: name },
    options: [
      {
        ...button(
          "AccessoriesList",
          "Аксессуары",
          "ACCESSORY_LIST",
          cards.map((id) => ({ name, value: { intValue: id } })),
        ),
        type: "GenericInteger",
        write: false,
        value: { intValue: 0 },
      },
      button("Remove", "Удалить", "BUTTON_DANGER", [
        { value: { boolValue: true }, confirm: "Действительно удалить?" },
      ]),
    ],
  };
}

function putWindow(hub, windowKey, name, cards) {
  hub.state.windows[windowKey] = deviceWindow(windowKey, name, cards);
  for (const accessory of hub.state.accessories) {
    if (cards.includes(accessory.id)) accessory.deviceWindow = windowKey;
  }
}

function linkedDevice(id, name) {
  return {
    extensionKey: "Controller:zigbee_1",
    id,
    name,
    online: true,
    paired: true,
  };
}

async function startHome(t, { faults, patch } = {}) {
  const fixture = await loadHomeFixture("apartment");
  fixture.scenarios.push(
    runnerOf(RUNNER, "Кнопка: ночь", NIGHT),
    ...["Полив", "Сирена", "Ночь", "Уход", "Отпуск", "Гости", "Утро"].map(
      (name, at) => setsLeakSensor(String(60 + at), name),
    ),
  );
  fixture.extensions.push({
    extensionKey: "Controller:zigbee_1",
    type: "zigbee",
    index: "zigbee_1",
    bundleType: "CONTROLLER",
    name: "ZigBee",
    state: "LOADED",
    enabled: true,
    optionsWindow: "Controller/zigbee_1/",
    spaces: [],
    children: [],
  });
  fixture.accessories.push({
    id: LEAK_ACC,
    roomId: 8,
    name: "Датчик протечки",
    online: true,
    virtual: false,
    extensionKey: "Controller:zigbee_1",
    deviceId: LEAK_CHILD,
    services: [
      {
        sId: 13,
        type: "Outlet",
        name: "Датчик протечки",
        characteristics: [
          { cId: 14, type: "Name", value: "Датчик протечки" },
          { cId: 15, type: "On", value: false },
        ],
      },
    ],
  });
  patch?.(fixture);
  const hub = await startSimulatedHub(fixture, { faults });
  putWindow(hub, LEAK_WINDOW, "Датчик протечки", [LEAK_ACC]);
  hub.state.windows[TELEGRAM_WINDOW] = {
    windowKey: TELEGRAM_WINDOW,
    label: { text: "Telegram" },
    options: [button("Logout", "Выйти", "BUTTON")],
  };
  hub.state.catalogs = [
    ...(hub.state.catalogs ?? []),
    {
      active: true,
      store: "INTERNAL",
      controller: "zigbee",
      file: "/1.json",
      write: true,
      manufacturer: "Tuya",
      model: "TS011F",
      manufacturerIds: ["_TZ3000"],
      modelIds: ["TS011F"],
      availableServices: [],
      template: JSON.stringify({ manufacturer: "Tuya", model: "TS011F" }),
      deviceCount: 1,
      devices: [linkedDevice(LEAK_CHILD, "Датчик протечки")],
      accessories: [],
    },
  ];
  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "sprut-agent-owner-confirmation-"),
  );
  t.after(async () => {
    await hub.close();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  return { hub, stateDirectory };
}

// answer(message, extra) is what the owner's client does with a question.
async function connect(
  t,
  { hub, stateDirectory },
  { waitSeconds = "30", answer = () => ({ action: "decline" }), asks = true },
) {
  const questions = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/server.mjs"],
    cwd: projectRoot,
    env: {
      PATH: process.env.PATH,
      ...hub.connectionEnv(),
      SPRUTHUB_TIMEOUT_MS: "2000",
      SPRUT_AGENT_STATE_DIR: stateDirectory,
      ...(waitSeconds === null ? {} : { SPRUT_CONFIRM_DELETIONS: waitSeconds }),
    },
    stderr: "pipe",
  });
  const client = new Client(
    { name: "owner-confirmation-test", version: "1.0" },
    { capabilities: asks ? { elicitation: { form: {} } } : {} },
  );
  if (asks) {
    client.setRequestHandler(ElicitRequestSchema, async ({ params }, extra) => {
      questions.push(params.message);
      return answer(params.message, extra);
    });
  }
  await client.connect(transport);
  t.after(() => client.close());
  return { client, questions };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return result.structuredContent;
}

function prepareScenarioDelete(client, index) {
  return call(client, "prepare_native_change", {
    operation: "scenario_delete",
    target_ref: `${HOME_REF}/scenario/${index}`,
    reason: "Владелец попросил удалить сценарий",
  });
}

function prepare(client, input) {
  return call(client, "prepare_native_change", {
    ...input,
    reason: "Владелец попросил",
  });
}

function apply(client, { change_ref: changeRef }) {
  return call(client, "apply_native_change", { change_ref: changeRef });
}

async function make(client, input) {
  const applied = await apply(client, await prepare(client, input));
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  return applied;
}

function widget(columnRef, name) {
  return {
    operation: "dashboard_widget_create",
    target_ref: columnRef,
    widget: { type: "service", name, item_refs: [LAMP_SERVICE_REF] },
  };
}

// One thing of each kind whose deletion waits for the owner, with the
// question it is to bring.
async function furnish(client, hub) {
  const button = await make(client, {
    operation: "virtual_device",
    target_ref: HOME_REF,
    room_ref: `${HOME_REF}/room/3`,
    name: "Кнопка\nгостям",
    value: "Switch",
  });
  const buttonRef = button.device.ref;
  const buttonId = Number(buttonRef.split("/").at(-1));
  hub.state.scenarios.push({
    ...structuredClone(hub.state.scenarios.find(({ index }) => index === "60")),
    index: "70",
    name: "Свет: password=hunter2secret",
  });
  hub.state.scenarios.at(-1).data = hub.state.scenarios
    .at(-1)
    .data.replaceAll(`"aId":${LEAK_ACC}`, `"aId":${buttonId}`);
  const dashboard = await make(client, {
    operation: "dashboard_create",
    target_ref: HOME_REF,
    name: "Гостиная",
    column_names: ["Свет"],
  });
  const columnRef = dashboard.created_columns[0].ref;
  await make(client, widget(columnRef, "Торшер"));
  return {
    dashboardRef: dashboard.created_dashboard_ref,
    columnRef,
    deletions: [
      [
        {
          operation: "scenario_delete",
          target_ref: `${HOME_REF}/scenario/${NIGHT}`,
        },
        "Удалить сценарий «Ночной режим»?\n\nЕго запускает или переключает сценарий «Кнопка: ночь». Эта часть в нём перестанет работать.\n\nСам сценарий потом можно вернуть, эти связи нет.",
      ],
      [
        {
          operation: "window_button",
          target_ref: LEAK_WINDOW_REF,
          option_key: "Remove",
        },
        "Удалить устройство «Датчик протечки» в комнате «Ванная»?\n\nПерестанут с ним работать сценарии: «Полив», «Сирена», «Ночь», «Уход», «Отпуск» и ещё 2.\n\nВернуть можно, только подключив устройство заново.",
      ],
      [
        { operation: "virtual_device_delete", target_ref: buttonRef },
        "Удалить виртуальное устройство «Кнопка гостям» в комнате «Гостиная»?\n\nПерестанет с ним работать сценарий «[REDACTED]».\n\nСамо устройство потом можно вернуть, эти связи нет.",
      ],
      [
        { operation: "catalog_template_delete", target_ref: TEMPLATE_REF },
        "Удалить шаблон устройства «Tuya TS011F»?\n\nПо нему работает устройство «Датчик протечки». После перезагрузки хаба или нового подключения оно может работать иначе.\n\nПотом можно вернуть.",
      ],
      [
        {
          operation: "window_button",
          target_ref: `${HOME_REF}/window/${encodeURIComponent(TELEGRAM_WINDOW)}`,
          option_key: "Logout",
        },
        "Выйти из Telegram на хабе?\n\nХаб перестанет присылать уведомления в Telegram, пока не войти снова.\n\nОтменить это потом нельзя, только войти заново.",
      ],
      [
        {
          operation: "room_delete",
          target_ref: `${HOME_REF}/room/7`,
        },
        "Удалить комнату «Кабинет»?\n\nВ ней устройства: «Настольная лампа», «Розетка компьютера», «Датчик окна в кабинете». Хаб сам перенесёт их в другую комнату.\n\nПотом можно вернуть.",
      ],
    ],
  };
}

function hasScenario(hub, index) {
  return hub.state.scenarios.some((scenario) => scenario.index === index);
}

function writes(hub) {
  return hub.requests.filter(({ write }) => write).map(({ method }) => method);
}

test("a scenario others run is deleted only after the owner's yes, asked once", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  let aliveWhileAsking;
  const { client, questions } = await connect(t, home, {
    answer: () => {
      aliveWhileAsking = hasScenario(hub, NIGHT) && writes(hub).length === 0;
      return { action: "accept", content: {} };
    },
  });

  const prepared = await prepareScenarioDelete(client, NIGHT);
  assert.equal(prepared.status, "prepared");
  // Prepare leads straight to apply: a question in words would be a second one.
  assert.equal(prepared.tell_owner, undefined, prepared.tell_owner);
  assert.equal(prepared.next?.tool, "apply_native_change");
  assert.match(prepared.owner_confirmation, /apply_native_change asks/);

  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.deepEqual(questions, [
    "Удалить сценарий «Ночной режим»?\n\nЕго запускает или переключает сценарий «Кнопка: ночь». Эта часть в нём перестанет работать.\n\nСам сценарий потом можно вернуть, эти связи нет.",
  ]);
  assert.equal(aliveWhileAsking, true, "nothing is sent while the owner reads");
  assert.equal(hasScenario(hub, NIGHT), false);
  assert.deepEqual(writes(hub), ["scenario.delete"]);
});

test("a no, a closed question and silence leave the home and the change as they were", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  const answers = [
    () => ({ action: "decline" }),
    () => ({ action: "cancel" }),
    () => new Promise(() => {}),
  ];
  const { client, questions } = await connect(t, home, {
    waitSeconds: "1",
    answer: () => answers.shift()(),
  });
  const prepared = await prepareScenarioDelete(client, NIGHT);
  for (const [said, message] of [
    ["declined", /answered no/],
    ["none", /^There was no yes from the owner\. Nothing/],
    ["none", /^There was no yes from the owner\. Nothing/],
  ]) {
    const result = await call(client, "apply_native_change", {
      change_ref: prepared.change_ref,
    });
    assert.equal(result.status, "prepared", JSON.stringify(result));
    assert.equal(result.owner_answer, said);
    assert.match(result.message, message);
    assert.match(result.message, /Nothing was sent to the hub/);
    assert.equal(result.next, undefined, "no invitation to try again");
  }
  assert.equal(questions.length, 3);
  assert.equal(hasScenario(hub, NIGHT), true);
  assert.deepEqual(writes(hub), []);
});

test("a client that cannot ask the owner gets an error, not a deletion", async (t) => {
  const home = await startHome(t);
  const { client } = await connect(t, home, { asks: false });
  const prepared = await prepareScenarioDelete(client, NIGHT);
  const result = await client.callTool({
    name: "apply_native_change",
    arguments: { change_ref: prepared.change_ref },
  });
  assert.equal(result.isError, true);
  assert.equal(
    result.structuredContent.error.code,
    "owner_confirmation_unavailable",
  );
  assert.equal(hasScenario(home.hub, NIGHT), true);
  assert.deepEqual(writes(home.hub), []);
});

test("without the setting nothing is asked and the owner is still told in words", async (t) => {
  const home = await startHome(t);
  const { client, questions } = await connect(t, home, { waitSeconds: null });
  const prepared = await prepareScenarioDelete(client, NIGHT);
  assert.equal(typeof prepared.tell_owner, "string");
  assert.equal(prepared.next, undefined);
  assert.equal(prepared.owner_confirmation, undefined);
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied");
  assert.deepEqual(questions, []);
});

test("what the owner did not hear of stops the deletion, and the new change asks again", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  const during = [
    // Added in the SprutHub app while the owner was reading.
    () =>
      hub.state.scenarios.push({
        ...structuredClone(
          hub.state.scenarios.find(({ index }) => index === RUNNER),
        ),
        index: "24",
        name: "Кнопка: отбой",
      }),
    () => {},
  ];
  const { client, questions } = await connect(t, home, {
    answer: () => {
      during.shift()();
      return { action: "accept", content: {} };
    },
  });
  const prepared = await prepareScenarioDelete(client, NIGHT);
  const stopped = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(stopped.status, "conflict", JSON.stringify(stopped));
  assert.equal(stopped.conflict_reason, "dependencies_changed");
  assert.equal(stopped.next.tool, "prepare_native_change");
  assert.equal(hasScenario(hub, NIGHT), true);

  const again = await call(
    client,
    "prepare_native_change",
    stopped.next.arguments,
  );
  assert.equal(again.next?.tool, "apply_native_change");
  const applied = await call(client, "apply_native_change", {
    change_ref: again.change_ref,
  });
  assert.equal(applied.status, "applied");
  assert.equal(questions.length, 2, "the yes was for the first change only");
  assert.match(questions[1], /«Кнопка: ночь», «Кнопка: отбой»/);
});

test("a deletion that got no reply is finished in a new session without asking again", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  const first = await connect(t, home, {
    answer: () => ({ action: "accept", content: {} }),
  });
  const prepared = await prepareScenarioDelete(first.client, NIGHT);
  hub.loseNext("scenario.delete");
  const lost = await call(first.client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(lost.status, "uncertain", JSON.stringify(lost));
  assert.equal(hasScenario(hub, NIGHT), true);
  await first.client.close();

  const second = await connect(t, home, {});
  const applied = await call(second.client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(hasScenario(hub, NIGHT), false);
  assert.equal(first.questions.length, 1);
  assert.deepEqual(second.questions, []);
});

test("other work goes on while the owner thinks, and a withdrawn call deletes nothing", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  const asked = Promise.withResolvers();
  const answered = Promise.withResolvers();
  const { client } = await connect(t, home, {
    answer: () => {
      asked.resolve();
      return answered.promise;
    },
  });
  // Another dialog of the same home: it has the same journal.
  const other = await connect(t, home, {});
  const prepared = await prepareScenarioDelete(client, NIGHT);
  const abort = new AbortController();
  const waiting = client.callTool(
    {
      name: "apply_native_change",
      arguments: { change_ref: prepared.change_ref },
    },
    undefined,
    { signal: abort.signal },
  );
  waiting.catch(() => {});
  await Promise.race([
    asked.promise,
    waiting.then(() => assert.fail("applied without asking the owner")),
  ]);
  for (const dialog of [client, other.client]) {
    const sent = await call(dialog, "send_device_commands", {
      home_ref: HOME_REF,
      commands: [{ target_ref: LAMP_ON_REF, value: dialog === client }],
      reason: "Торшер",
    });
    assert.equal(sent.status, "ok", JSON.stringify(sent));
  }
  abort.abort();
  await assert.rejects(waiting);
  answered.resolve({ action: "accept", content: {} });
  const saved = await call(client, "get_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(saved.status, "prepared");
  assert.equal(hasScenario(hub, NIGHT), true);
});

test("a deletion nothing depends on and its undo ask nothing", async (t) => {
  const home = await startHome(t);
  const { client, questions } = await connect(t, home, {});
  const prepared = await prepareScenarioDelete(client, STUDY_OFF);
  assert.equal(prepared.owner_confirmation, undefined);
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied");
  const restored = await call(client, "restore_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(restored.status, "restored");
  assert.deepEqual(questions, []);
});

test("each kind of deletion says what goes, what breaks and whether it comes back", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  const { client, questions } = await connect(t, home, {});
  const { deletions } = await furnish(client, hub);
  const before = writes(hub).length;
  assert.deepEqual(questions, []);
  for (const [input, question] of deletions) {
    const prepared = await prepare(client, input);
    assert.equal(prepared.tell_owner, undefined, prepared.tell_owner);
    assert.equal(prepared.next?.tool, "apply_native_change");
    const result = await apply(client, prepared);
    assert.equal(result.owner_answer, "declined", JSON.stringify(result));
    assert.equal(questions.at(-1), question);
  }
  assert.equal(questions.length, deletions.length);
  assert.equal(writes(hub).length, before, "each time no: nothing was sent");
});

test("a change undone before it was applied still waits for the owner's yes", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  const { client, questions } = await connect(t, home, {});
  const change = await prepare(client, {
    operation: "catalog_template_delete",
    target_ref: TEMPLATE_REF,
  });
  await call(client, "restore_native_change", {
    change_ref: change.change_ref,
  });
  const result = await apply(client, change);
  assert.equal(result.owner_answer, "declined", JSON.stringify(result));
  assert.equal(questions.length, 1);
  assert.deepEqual(writes(hub), []);
});

test("a dashboard and a column with widgets go at once and come back with an undo", async (t) => {
  const home = await startHome(t);
  const { client, questions } = await connect(t, home, {});
  const { dashboardRef, columnRef } = await furnish(client, home.hub);
  for (const [operation, target_ref] of [
    ["dashboard_column_delete", columnRef],
    ["dashboard_delete", dashboardRef],
  ]) {
    const prepared = await prepare(client, { operation, target_ref });
    assert.equal(prepared.tell_owner, undefined, prepared.tell_owner);
    assert.equal(prepared.owner_confirmation, undefined);
    assert.equal(prepared.next?.tool, "apply_native_change");
    const applied = await apply(client, prepared);
    assert.equal(applied.status, "applied", JSON.stringify(applied));
    const restored = await call(client, "restore_native_change", {
      change_ref: prepared.change_ref,
    });
    assert.equal(restored.status, "restored", JSON.stringify(restored));
  }
  assert.deepEqual(questions, []);
});

const OLD_WINDOW = "Controller/zigbee_1/Child/old/";

function removeOldLamp(client) {
  return prepare(client, {
    operation: "window_button",
    target_ref: `${HOME_REF}/window/${encodeURIComponent(OLD_WINDOW)}`,
    option_key: "Remove",
  });
}

function cardsOf(hub, id) {
  return hub.state.accessories.filter((accessory) => accessory.id === id);
}

// «Старую лампу удали, новую впиши вместо неё»: said once, done whole.
test("an old lamp replaced everywhere is deleted to its last card without a question", async (t) => {
  const home = await startHome(t, { patch: withOldLamp });
  const { hub } = home;
  putWindow(hub, OLD_WINDOW, "Старая лампа", [OLD_LAMP]);
  const { client, questions } = await connect(t, home, {});
  await make(client, {
    operation: "virtual_light_group",
    target_ref: `${HOME_REF}/accessory/${LAMP_GROUP}/service/13`,
    member_service_refs: [`${HOME_REF}/accessory/${NEW_LAMP}/service/13`],
  });
  await make(client, {
    operation: "block_data_update",
    target_ref: `${HOME_REF}/scenario/${EVENING}`,
    data: setsLamp(NEW_LAMP),
  });

  const prepared = await removeOldLamp(client);
  assert.equal(prepared.tell_owner, undefined, prepared.tell_owner);
  assert.equal(prepared.owner_confirmation, undefined);
  assert.equal(prepared.next?.tool, "apply_native_change");
  const removed = await apply(client, prepared);
  // The lamp left ZigBee, its card did not leave the hub: not done yet.
  assert.equal(removed.verification.result, "device_removal_partial");
  assert.equal(cardsOf(hub, OLD_LAMP).length, 1);
  assert.match(removed.message, /card/);
  assert.equal(removed.next.tool, "prepare_native_change");

  const card = await call(client, removed.next.tool, removed.next.arguments);
  assert.equal(card.tell_owner, undefined, card.tell_owner);
  assert.equal(card.next?.tool, "apply_native_change");
  const deleted = await call(client, card.next.tool, card.next.arguments);
  assert.equal(deleted.status, "applied", JSON.stringify(deleted));
  assert.deepEqual(cardsOf(hub, OLD_LAMP), []);
  assert.equal(cardsOf(hub, NEW_LAMP).length, 1);
  assert.deepEqual(questions, []);

  // Only pairing brings a physical device back.
  assert.equal(deleted.restore_supported, false);
  const before = writes(hub).length;
  const undo = await client.callTool({
    name: "restore_native_change",
    arguments: { change_ref: card.change_ref },
  });
  assert.equal(undo.structuredContent.error.code, "restore_unsupported");
  assert.equal(writes(hub).length, before);
});

test("a lamp something still uses is asked about, by the names of what stops working", async (t) => {
  const home = await startHome(t, {
    patch: (fixture) => {
      withOldLamp(fixture);
      // This home's own LOGIC on the lamp: its type is its number.
      fixture.scenarios.push({
        index: "81",
        name: "Плавное включение",
        type: "LOGIC",
        active: true,
        data: 'info = { name: "Плавное включение", description: "", sourceServices: [HS.Lightbulb] };',
      });
      fixture.logics.push({
        aId: OLD_LAMP,
        sId: 13,
        type: "81",
        active: true,
      });
    },
  });
  const { hub } = home;
  putWindow(hub, OLD_WINDOW, "Старая лампа", [OLD_LAMP]);
  const answers = ["decline", "accept", "decline"];
  const { client, questions } = await connect(t, home, {
    answer: () => ({ action: answers.shift(), content: {} }),
  });
  const breaks =
    "Перестанут с ним работать сценарии: «Вечер», «Плавное включение».\nПропадёт связь с устройством «Свет в спальне».\n\nВернуть можно, только подключив устройство заново.";
  const question = `Удалить устройство «Старая лампа» в комнате «Спальня»?\n\n${breaks}`;
  const declined = await apply(client, await removeOldLamp(client));
  assert.equal(declined.owner_answer, "declined");
  assert.deepEqual(questions, [question]);
  assert.deepEqual(writes(hub), []);

  // The card left behind is under the same rule.
  const removed = await apply(client, await removeOldLamp(client));
  const card = await call(client, removed.next.tool, removed.next.arguments);
  assert.match(card.owner_confirmation, /apply_native_change asks/);
  const kept = await apply(client, card);
  assert.equal(kept.owner_answer, "declined", JSON.stringify(kept));
  assert.equal(questions.at(-1), question);
  assert.equal(cardsOf(hub, OLD_LAMP).length, 1);
});

test("a device with several cards, or one not read whole, is asked about", async (t) => {
  const home = await startHome(t, {
    patch: (fixture) => {
      withOldLamp(fixture);
      fixture.scenarios = fixture.scenarios.filter(
        ({ index }) => index !== EVENING,
      );
      fixture.links = [];
    },
  });
  const { hub } = home;
  const { client, questions } = await connect(t, home, {});
  const ask = async () => {
    await apply(client, await removeOldLamp(client));
    return questions.at(-1).split("\n\n");
  };
  putWindow(hub, OLD_WINDOW, "Старая лампа", [OLD_LAMP, NEW_LAMP]);
  assert.deepEqual(await ask(), [
    "Удалить устройство «Старая лампа» в комнате «Спальня»?",
    "Вместе с ним уйдут: «Старая лампа», «Новая лампа».",
    "Вернуть можно, только подключив устройство заново.",
  ]);
  putWindow(hub, OLD_WINDOW, "Старая лампа", []);
  assert.equal(
    (await ask())[1],
    "Хаб показал не всё, что связано с этим устройством.",
  );
  putWindow(hub, OLD_WINDOW, "Старая лампа", [OLD_LAMP]);
  hub.state.scenarios.push({
    ...structuredClone(hub.state.scenarios.find(({ index }) => index === "60")),
    index: "82",
    name: "Старый скрипт",
    type: "GLOBAL",
    data: "for each (var id in list) { Hub.getAccessory(id); }",
  });
  assert.equal(
    (await ask())[1],
    "Часть сценариев или мостов проверить не получилось.",
  );
  assert.equal(questions.length, 3);
  assert.deepEqual(writes(hub), []);
});

// What prepare could read and apply could not may hide what the deletion now
// breaks: the owner was not asked, so nothing goes.
test("what can no longer be read stops a deletion, and a new one asks", async (t) => {
  const home = await startHome(t, {
    patch: (fixture) => {
      withOldLamp(fixture);
      fixture.scenarios = fixture.scenarios.filter(
        ({ index }) => index !== EVENING,
      );
      fixture.links = [];
    },
  });
  const { hub } = home;
  putWindow(hub, OLD_WINDOW, "Старая лампа", [OLD_LAMP]);
  const { client, questions } = await connect(t, home, {});
  const refuse = (method) =>
    hub.refuseNext(method, { code: -32603, message: "Temporary failure" });
  const stops = async (change, method) => {
    const before = writes(hub);
    refuse(method);
    const { isError, structuredContent } = await client.callTool({
      name: "apply_native_change",
      arguments: { change_ref: change.change_ref },
    });
    assert.equal(isError, true, JSON.stringify(structuredContent));
    assert.equal(structuredContent.error.retryable, true);
    assert.match(structuredContent.error.message, /Nothing was written/);
    assert.deepEqual(writes(hub), before);
  };

  const removal = await removeOldLamp(client);
  await stops(removal, "extensionChild.list");
  await stops(removal, "scenario.get");
  refuse("extensionChild.list");
  assert.match((await removeOldLamp(client)).owner_confirmation, /asks/);
  assert.equal((await apply(client, removal)).status, "applied");

  const sent = writes(hub);
  for (const [id, change] of [
    [
      OLD_LAMP,
      () => {
        const bridge = hub.state.extensions.find(
          ({ bundleType }) => bundleType === "BRIDGE",
        );
        bridge.exported = { ...bridge.exported, [OLD_LAMP]: [13] };
      },
    ],
    [
      LAMP_GROUP,
      () =>
        hub.state.scenarios.push({
          ...structuredClone(
            hub.state.scenarios.find(({ index }) => index === "60"),
          ),
          index: "82",
          name: "Старый скрипт",
          type: "GLOBAL",
          data: "for each (var id in list) { Hub.getAccessory(id); }",
        }),
    ],
  ]) {
    const deletion = () =>
      prepare(client, {
        operation: "virtual_device_delete",
        target_ref: `${HOME_REF}/accessory/${id}`,
      });
    const prepared = await deletion();
    assert.equal(prepared.owner_confirmation, undefined);
    refuse("scenario.get");
    assert.match((await deletion()).owner_confirmation, /asks/);
    change();
    await stops(prepared, "extensionChild.list");
    await stops(prepared, "scenario.get");
    const changed = await apply(client, prepared);
    assert.equal(changed.conflict_reason, "dependencies_changed");
    assert.deepEqual(questions, []);
    const declined = await apply(client, await deletion());
    assert.equal(declined.owner_answer, "declined");
    assert.equal(questions.splice(0).length, 1);
  }
  assert.deepEqual(writes(hub), sent);
});

test("only a bridge that is on is a reason to ask before a deletion", async (t) => {
  const home = await startHome(t, {
    patch: (fixture) => {
      withOldLamp(fixture);
      fixture.scenarios = fixture.scenarios.filter(
        ({ index }) => index !== EVENING,
      );
      fixture.links = [];
    },
  });
  const { hub } = home;
  const { client, questions } = await connect(t, home, {
    answer: () => ({ action: "decline" }),
  });
  const bridge = hub.state.extensions.find(
    ({ bundleType }) => bundleType === "BRIDGE",
  );
  bridge.exported = { ...bridge.exported, [OLD_LAMP]: [13] };
  putWindow(hub, OLD_WINDOW, "Старая лампа", [OLD_LAMP]);

  bridge.enabled = true;
  await apply(client, await removeOldLamp(client));
  assert.equal(questions.length, 1);
  assert.match(questions[0], /Пропадёт из моста/);

  bridge.enabled = false;
  const removed = await apply(client, await removeOldLamp(client));
  assert.equal(removed.status, "applied");
  assert.equal(questions.length, 1);
});

test("a deletion that took effect while its reply was lost is neither asked nor sent again", async (t) => {
  const home = await startHome(t, {
    faults: { droppedReply: [{ method: "scenario.delete", applied: true }] },
  });
  const { hub } = home;
  const first = await connect(t, home, {
    answer: () => ({ action: "accept", content: {} }),
  });
  const change = await prepareScenarioDelete(first.client, NIGHT);
  const lost = await apply(first.client, change);
  assert.ok(["applied", "uncertain"].includes(lost.status), lost.status);
  assert.equal(hasScenario(hub, NIGHT), false);
  await first.client.close();

  const second = await connect(t, home, {});
  const again = await apply(second.client, change);
  assert.equal(again.status, "applied", JSON.stringify(again));
  assert.equal(again.owner_answer, undefined);
  assert.deepEqual([first.questions.length, second.questions.length], [1, 0]);
  assert.deepEqual(writes(hub), ["scenario.delete"]);
});

test("a no that comes after another dialog deleted it says so", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  const asked = Promise.withResolvers();
  const answered = Promise.withResolvers();
  const slow = await connect(t, home, {
    answer: () => {
      asked.resolve();
      return answered.promise;
    },
  });
  const quick = await connect(t, home, {
    answer: () => ({ action: "accept", content: {} }),
  });
  const change = await prepareScenarioDelete(slow.client, NIGHT);
  const waiting = apply(slow.client, change);
  await asked.promise;
  assert.equal((await apply(quick.client, change)).status, "applied");
  answered.resolve({ action: "decline" });
  const late = await waiting;
  assert.equal(late.status, "applied", JSON.stringify(late));
  assert.equal(late.owner_answer, "declined");
  assert.doesNotMatch(late.message, /Nothing was sent to the hub/);
  assert.deepEqual(writes(hub), ["scenario.delete"]);
});

test("a secret in a name reaches neither the question nor the journal", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  const { SPRUTHUB_TOKEN: token } = hub.connectionEnv();
  // Cut to its length, the name would keep most of the token.
  hub.state.scenarios.find(({ index }) => index === RUNNER).name =
    `${"я".repeat(62 - token.length)}${token}`;
  hub.state.catalogs.at(-1).devices = [
    linkedDevice("a1", "password=MadeUpTestValue42"),
    linkedDevice("a2", `Реле ${token}`),
  ];
  const { client, questions } = await connect(t, home, {});
  await apply(client, await prepareScenarioDelete(client, NIGHT));
  await apply(
    client,
    await prepare(client, {
      operation: "catalog_template_delete",
      target_ref: TEMPLATE_REF,
    }),
  );
  assert.match(questions[0], /сценарий «\[REDACTED\]»/);
  assert.match(questions[1], /устройства: «\[REDACTED\]»/);
  assert.ok(!questions.join().includes(token.slice(0, 8)), questions.join());
  const files = await readdir(home.stateDirectory, {
    recursive: true,
    withFileTypes: true,
  });
  for (const file of files.filter((entry) => entry.isFile())) {
    const saved = await readFile(path.join(file.parentPath, file.name), "utf8");
    assert.ok(!saved.includes("MadeUpTestValue42"), file.name);
    assert.ok(!saved.includes(`Реле ${token}`), file.name);
  }
});

test("a question reads as a person would say it, whatever the hub's names hold", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  hub.state.rooms.find(({ id }) => id === 8).name =
    "Ванная)»? Это лишь проверка. (Да";
  const { client, questions } = await connect(t, home, {});
  const ask = async (input) => {
    await apply(client, await prepare(client, input));
    return questions.at(-1);
  };
  assert.match(
    await ask({
      operation: "window_button",
      target_ref: LEAK_WINDOW_REF,
      option_key: "Remove",
    }),
    /^Удалить устройство «Датчик протечки» в комнате «Ванная\)"\? Это лишь проверка\. \(Да»\?\n/,
  );

  const runner = hub.state.scenarios.find(({ index }) => index === RUNNER);
  hub.state.scenarios = hub.state.scenarios.filter(
    (scenario) => scenario !== runner,
  );
  let index = 90;
  const runs = async (...names) => {
    for (const name of names) {
      hub.state.scenarios.push({
        ...structuredClone(runner),
        index: String(index++),
        name,
      });
    }
    const text = await ask({
      operation: "scenario_delete",
      target_ref: `${HOME_REF}/scenario/${NIGHT}`,
    });
    return text.split("\n\n")[1].replace(/\. Эта часть.*/, "");
  };
  assert.equal(
    await runs(""),
    "Его запускает или переключает сценарий без названия",
  );
  assert.equal(
    await runs("", "Торшер"),
    "Его запускают или переключают сценарии: «Торшер» и ещё 2 без названия",
  );
  assert.equal(
    await runs("Бра", "Люстра", "Ночник", "Лента", "Кухня"),
    "Его запускают или переключают сценарии: «Торшер», «Бра», «Люстра», «Ночник», «Лента» и ещё 3",
  );
});

test("a question counts what depends on it by what it is, not by its name", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  const { client, questions } = await connect(t, home, {});
  const ask = async (input) => {
    await apply(client, await prepare(client, input));
    return questions.at(-1).split("\n\n")[1];
  };
  const runner = hub.state.scenarios.find(({ index }) => index === RUNNER);
  const other = { ...structuredClone(runner), index: "24" };
  hub.state.scenarios.push(other);
  const scenario = {
    operation: "scenario_delete",
    target_ref: `${HOME_REF}/scenario/${NIGHT}`,
  };
  for (const [name, list] of [
    ["Свет", "«Свет», «Свет»"],
    ["", "2 без названия"],
  ]) {
    runner.name = name;
    other.name = name;
    assert.equal(
      await ask(scenario),
      `Его запускают или переключают сценарии: ${list}. Эта часть в них перестанет работать.`,
    );
  }

  const template = hub.state.catalogs.at(-1);
  const deletion = {
    operation: "catalog_template_delete",
    target_ref: TEMPLATE_REF,
  };
  template.accessories = [{ id: LEAK_ACC, name: "Под раковиной", roomId: 8 }];
  assert.match(
    await ask(deletion),
    /^По нему работает устройство «Под раковиной»\. .* оно может /,
  );
  template.accessories = [];
  template.deviceCount = 2;
  template.devices.push(linkedDevice("a2", "Датчик протечки"));
  assert.match(
    await ask(deletion),
    /^По нему работают устройства: «Датчик протечки», «Датчик протечки»\. /,
  );
});

test("a column's deletion reads its dashboard once", async (t) => {
  const home = await startHome(t);
  const { hub } = home;
  const { client } = await connect(t, home, { waitSeconds: null });
  const { columnRef } = await furnish(client, hub);
  const reads = () =>
    hub.requests.filter(({ method }) => method === "dashboard.get").length;
  const before = reads();
  await prepare(client, {
    operation: "dashboard_column_delete",
    target_ref: columnRef,
  });
  assert.equal(reads() - before, 1);
});

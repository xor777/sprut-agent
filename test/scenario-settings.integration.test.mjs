import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  diffHomeSnapshots,
  loadHomeFixture,
  startSimulatedHub,
} from "./support/simulated-hub.mjs";

// The owner renames a scenario, changes its description, has it run when
// the hub starts or run its actions one after another, for a BLOCK, a LOGIC
// and a GLOBAL, through the public MCP tools. The simulator changes these
// as the owner's 3.0.0 hub did on 2026-10-13 (research/protocol/
// 2026-10-13-wave4-contracts.md): the scenario's options window changes
// them, and a LOGIC's code sets its name, description and onStart again
// on every code write, so for a LOGIC those three are changed in its code.
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const homeRef = "spruthub://hub/sim-apartment-01";
const BLOCK = "5";
const LOGIC = "9";
const GLOBAL = "20";
const BUILT_IN = "21";
// A LOGIC whose code holds a camera link with a key: every answer shows
// that code as [REDACTED].
const KEYED_LOGIC = "22";
const LOGIC_NAME = "Защита от протечки";
const LOGIC_DESC = "Отключает розетку чайника при протечке под мойкой";

function scenarioRef(index) {
  return `${homeRef}/scenario/${index}`;
}

async function setup(t, { extraScenarios = [] } = {}) {
  const fixture = await loadHomeFixture("apartment");
  fixture.scenarios.push(
    ...extraScenarios,
    {
      index: GLOBAL,
      name: "Переменные дома",
      desc: "Общие флаги",
      type: "GLOBAL",
      active: true,
      data: "let away = false;",
    },
    {
      index: BUILT_IN,
      name: "Плавное включение",
      type: "LOGIC",
      predefined: true,
      active: true,
      onStart: true,
      data: [
        "info = {",
        '  name: "Плавное включение",',
        '  description: "Встроенная логика хаба",',
        "  onStart: true,",
        "  sourceServices: [HS.Lightbulb],",
        "  sourceCharacteristics: [HC.On],",
        "};",
        "function trigger() {}",
      ].join("\n"),
    },
    {
      index: KEYED_LOGIC,
      name: "Снимок с камеры",
      desc: "Сохраняет снимок при звонке",
      type: "LOGIC",
      active: true,
      onStart: false,
      sync: false,
      data: [
        "info = {",
        '  name: "Снимок с камеры",',
        '  description: "Сохраняет снимок при звонке",',
        "  onStart: false,",
        "  sourceServices: [HS.Doorbell],",
        "  sourceCharacteristics: [HC.ProgrammableSwitchEvent],",
        "};",
        "function trigger() {",
        '  Hub.http("http://camera.local/snapshot?token=f81d4fae7dec").get();',
        "}",
      ].join("\n"),
    },
  );
  const hub = await startSimulatedHub(fixture);
  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "sprut-agent-scenario-settings-"),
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
  const client = new Client({
    name: "scenario-settings-test",
    version: "1.0.0",
  });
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

async function refusal(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, result.content[0]?.text);
  return result.structuredContent;
}

async function change(client, index, optionKey, value) {
  const prepared = await call(client, "prepare_native_change", {
    operation: "window_option",
    target_ref: scenarioRef(index),
    option_key: optionKey,
    value,
    reason: "Владелец попросил",
  });
  assert.equal(prepared.status, "prepared");
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  return prepared;
}

async function restore(client, prepared) {
  const restored = await call(client, "restore_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(restored.status, "restored", JSON.stringify(restored));
}

function scenarioOf(hub, index) {
  return hub.state.scenarios.find((scenario) => scenario.index === index);
}

// What the scenario's options window itself holds for a LOGIC (the window
// of a LOGIC keeps its own Name, Desc and OnStart).
function storedWindowValue(hub, index, key) {
  const window = hub.state.windows[scenarioOf(hub, index).optionsWindow];
  const value = window.options.find((option) => option.key === key).value;
  return Object.values(value)[0];
}

function windowRef(hub, index) {
  return `${homeRef}/window/${encodeURIComponent(scenarioOf(hub, index).optionsWindow)}`;
}

// The owner changes an option in the SprutHub app: its options window.
function ownerWritesWindow(hub, index, key, value) {
  const reply = hub.request({
    window: {
      update: {
        windowKey: scenarioOf(hub, index).optionsWindow,
        options: [{ key, value }],
      },
    },
  });
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
}

// Requests since `from` that carry a scenario's name, description or
// flags in scenario.update, which SprutHub acknowledges and ignores.
function ignoredMetadataUpdates(hub, from) {
  return hub.requests
    .slice(from)
    .filter(
      ({ method, params }) =>
        method === "scenario.update" &&
        ["name", "desc", "onStart", "sync", "active"].some((field) =>
          Object.hasOwn(params.scenario.update, field),
        ),
    );
}

function changedKeys(before, after) {
  return diffHomeSnapshots(before, after).map(({ key }) => key);
}

test("window_option renames a BLOCK and a GLOBAL, and restore puts each back", async (t) => {
  const { hub, client } = await setup(t);
  const initial = hub.snapshot();
  const renames = [
    [BLOCK, "Ночь"],
    [GLOBAL, "Флаги дома"],
  ];
  const prepared = [];
  for (const [index, name] of renames) {
    const sentBefore = hub.requests.length;
    const renamed = await change(client, index, "Name", name);
    assert.deepEqual(renamed.diff.value, {
      from: initial[`scenario/${index}/name`],
      to: name,
      kind: "stringValue",
    });
    assert.equal(scenarioOf(hub, index).name, name);
    assert.deepEqual(ignoredMetadataUpdates(hub, sentBefore), []);
    prepared.push(renamed);
  }
  assert.deepEqual(
    changedKeys(initial, hub.snapshot()),
    [`scenario/${BLOCK}/name`, `scenario/${GLOBAL}/name`].sort(),
  );

  for (const renamed of prepared.reverse()) await restore(client, renamed);
  assert.deepEqual(diffHomeSnapshots(initial, hub.snapshot()), []);
});

// SprutHub sets a LOGIC's name, description and start on boot from info in
// its code on every code write (research/protocol/2026-10-13-wave4-
// contracts.md 1.5), so they are changed there; its options window would
// hold them only until the next code write.
test("a LOGIC's Name, Desc and OnStart in its options window are refused before anything is sent and point to its code, while its Sync changes", async (t) => {
  const { hub, client } = await setup(t);
  const initial = hub.snapshot();
  const readCode = {
    tool: "get_entity",
    arguments: { entity_ref: scenarioRef(LOGIC), include: ["configuration"] },
  };
  for (const [optionKey, value] of [
    ["Name", "Протечка под мойкой"],
    ["Desc", "Новое описание"],
    ["OnStart", true],
  ]) {
    const refused = await refusal(client, "prepare_native_change", {
      operation: "window_option",
      target_ref: scenarioRef(LOGIC),
      option_key: optionKey,
      value,
      reason: "Владелец попросил",
    });
    assert.equal(refused.error.code, "logic_info_in_code", optionKey);
    assert.deepEqual(refused.next, readCode, optionKey);
    const contract = await refusal(client, "get_native_change_contract", {
      operation: "window_option",
      target_ref: scenarioRef(LOGIC),
      option_key: optionKey,
    });
    assert.equal(contract.error.code, "logic_info_in_code", optionKey);
    // Its options window written by the window ref is refused the same way.
    const direct = await refusal(client, "prepare_native_change", {
      operation: "window_option",
      target_ref: windowRef(hub, LOGIC),
      option_key: optionKey,
      value,
      reason: "Владелец попросил",
    });
    assert.equal(direct.error.code, "logic_info_in_code", optionKey);
    assert.deepEqual(direct.next, readCode, optionKey);
  }
  assert.deepEqual(hub.writes(), []);

  const entity = await call(client, "get_entity", {
    entity_ref: scenarioRef(LOGIC),
  });
  const offers = Object.fromEntries(
    entity.entity.metadata_options.map(({ key, native_change: offer }) => [
      key,
      offer,
    ]),
  );
  for (const key of ["Name", "Desc", "OnStart"]) {
    assert.equal(offers[key].supported, false, key);
    assert.equal(offers[key].reason, "logic_info_in_code", key);
    assert.deepEqual(offers[key].next, readCode, key);
  }
  assert.equal(offers.Sync.supported, true);

  const sync = await change(client, LOGIC, "Sync", true);
  assert.equal(scenarioOf(hub, LOGIC).sync, true);
  assert.deepEqual(
    hub.writes().map(({ method }) => method),
    ["window.update"],
  );
  await restore(client, sync);
  assert.deepEqual(diffHomeSnapshots(initial, hub.snapshot()), []);
});

// Code with credential-shaped text reads back as [REDACTED], so the agent
// cannot change info in it, and writing [REDACTED] back is refused: the
// refusal and the offer send the owner to the SprutHub app instead of to
// a code the agent cannot read.
test("a LOGIC whose code the agent cannot read is not renamed through it: the refusal and get_entity say the owner changes it in the SprutHub app", async (t) => {
  const { hub, client } = await setup(t);
  const entity = await call(client, "get_entity", {
    entity_ref: scenarioRef(KEYED_LOGIC),
    include: ["configuration"],
  });
  assert.equal(entity.entity.configuration.value, "[REDACTED]");
  const offers = Object.fromEntries(
    entity.entity.metadata_options.map(({ key, native_change: offer }) => [
      key,
      offer,
    ]),
  );
  const refusals = [];
  for (const [optionKey, value] of [
    ["Name", "Камера у двери"],
    ["Desc", "Новое описание"],
    ["OnStart", true],
  ]) {
    assert.equal(offers[optionKey].supported, false, optionKey);
    assert.equal(offers[optionKey].reason, "logic_info_in_code", optionKey);
    refusals.push(
      ["offer", offers[optionKey]],
      [
        "scenario ref",
        await refusal(client, "prepare_native_change", {
          operation: "window_option",
          target_ref: scenarioRef(KEYED_LOGIC),
          option_key: optionKey,
          value,
          reason: "Владелец попросил",
        }),
      ],
      [
        "window ref",
        await refusal(client, "prepare_native_change", {
          operation: "window_option",
          target_ref: windowRef(hub, KEYED_LOGIC),
          option_key: optionKey,
          value,
          reason: "Владелец попросил",
        }),
      ],
      [
        "contract",
        await refusal(client, "get_native_change_contract", {
          operation: "window_option",
          target_ref: scenarioRef(KEYED_LOGIC),
          option_key: optionKey,
        }),
      ],
    );
  }
  for (const [where, answer] of refusals) {
    const message = answer.message ?? answer.error?.message;
    assert.equal(answer.error?.code ?? answer.reason, "logic_info_in_code");
    // No way into a code read that shows only [REDACTED].
    assert.equal(answer.next, undefined, where);
    assert.match(message, /SprutHub app/, where);
  }
  assert.equal(offers.Sync.supported, true);
  assert.deepEqual(hub.writes(), []);
});

test("«переименуй сценарий» of a LOGIC follows the refusal to its code: info.name changes, the prepare says the name it sets, and restore puts the old name back", async (t) => {
  const { hub, client } = await setup(t);
  const initial = hub.snapshot();
  const source = scenarioOf(hub, LOGIC).data;
  const newName = "Протечка под мойкой";
  const refused = await refusal(client, "prepare_native_change", {
    operation: "window_option",
    target_ref: scenarioRef(LOGIC),
    option_key: "Name",
    value: newName,
    reason: "Переименовать",
  });
  const entity = await call(client, refused.next.tool, refused.next.arguments);
  const renamedSource = entity.entity.configuration.value.replace(
    `name: "${LOGIC_NAME}"`,
    `name: "${newName}"`,
  );
  assert.notEqual(renamedSource, source);

  const prepared = await call(client, "prepare_native_change", {
    operation: "logic_source_update",
    target_ref: scenarioRef(LOGIC),
    source: renamedSource,
    reason: "Переименовать",
  });
  assert.equal(prepared.status, "prepared");
  assert.deepEqual(prepared.code_sets, [
    { field: "name", from: LOGIC_NAME, to: newName },
  ]);
  assert.equal(prepared.restore_code_sets, undefined);
  assert.equal(prepared.warnings, undefined);
  assert.equal(prepared.diff.editable_flags.to.name, newName);

  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(scenarioOf(hub, LOGIC).name, newName);
  assert.deepEqual(
    changedKeys(initial, hub.snapshot()),
    [`scenario/${LOGIC}/data`, `scenario/${LOGIC}/name`].sort(),
  );

  await restore(client, prepared);
  assert.equal(scenarioOf(hub, LOGIC).data, source);
  assert.deepEqual(diffHomeSnapshots(initial, hub.snapshot()), []);
});

// The owner renamed the LOGIC in the app: only its options window, its code
// keeps the old info.name. Any code write, the agent's or its undo, takes
// the name from info again; prepare says so before anything is sent.
test("a code edit of a LOGIC renamed in the app says it sets the old name back and that its restore does not bring the app's name back", async (t) => {
  const { hub, client } = await setup(t);
  const source = scenarioOf(hub, LOGIC).data;
  ownerWritesWindow(hub, LOGIC, "Name", { stringValue: "Имя из приложения" });
  assert.equal(scenarioOf(hub, LOGIC).name, "Имя из приложения");

  const sentBefore = hub.requests.length;
  const edit = await call(client, "prepare_native_change", {
    operation: "logic_source_update",
    target_ref: scenarioRef(LOGIC),
    source: source.replace(
      'log("Протечка: розетка чайника отключена")',
      'log("Протечка: розетка отключена")',
    ),
    reason: "Короче запись в журнале",
  });
  assert.equal(edit.status, "prepared");
  assert.deepEqual(edit.code_sets, [
    { field: "name", from: "Имя из приложения", to: LOGIC_NAME },
  ]);
  assert.deepEqual(edit.restore_code_sets, [
    { field: "name", before_change: "Имя из приложения", to: LOGIC_NAME },
  ]);
  assert.equal(edit.warnings.length, 2);
  assert.deepEqual(writesSince(hub, sentBefore), []);

  // Renamed in the code as well: the new name is what the code sets; its
  // restore still sets the code's old info.name, not the app's name.
  const renamed = await call(client, "prepare_native_change", {
    operation: "logic_source_update",
    target_ref: scenarioRef(LOGIC),
    source: source.replace(`name: "${LOGIC_NAME}"`, 'name: "Мойка"'),
    reason: "Переименовать",
  });
  assert.deepEqual(renamed.code_sets, [
    { field: "name", from: "Имя из приложения", to: "Мойка" },
  ]);
  assert.deepEqual(renamed.restore_code_sets, [
    { field: "name", before_change: "Имя из приложения", to: LOGIC_NAME },
  ]);
  const applied = await call(client, "apply_native_change", {
    change_ref: renamed.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(scenarioOf(hub, LOGIC).name, "Мойка");
  const read = await call(client, "get_native_change", {
    change_ref: renamed.change_ref,
  });
  assert.deepEqual(read.restore_code_sets, renamed.restore_code_sets);

  const restored = await call(client, "restore_native_change", {
    change_ref: renamed.change_ref,
  });
  assert.equal(restored.status, "restored", JSON.stringify(restored));
  assert.deepEqual(restored.restore_code_sets, renamed.restore_code_sets);
  assert.equal(scenarioOf(hub, LOGIC).data, source);
  assert.equal(scenarioOf(hub, LOGIC).name, LOGIC_NAME);
});

// The final review of the earlier candidate crashed here: the current code
// passes info on, so what it sets cannot be read without running it.
test("a code edit of a LOGIC whose current code passes info on is prepared, applied and restored to that exact code, and says the values after restore are unknown", async (t) => {
  const { hub, client } = await setup(t);
  const clean = scenarioOf(hub, LOGIC).data;
  const passing = `${clean}\nfunction helper(meta){meta.onStart=false} helper(info);`;
  hub.request({ scenario: { update: { index: LOGIC, data: passing } } });
  const before = hub.snapshot();

  const prepared = await call(client, "prepare_native_change", {
    operation: "logic_source_update",
    target_ref: scenarioRef(LOGIC),
    source: clean,
    reason: "Убрать лишнюю функцию",
  });
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.code_sets, undefined);
  assert.deepEqual(prepared.restore_code_sets, [
    { field: "name", before_change: LOGIC_NAME, unknown: true },
    { field: "description", before_change: LOGIC_DESC, unknown: true },
    { field: "on_start", before_change: false, unknown: true },
  ]);
  assert.equal(prepared.warnings.length, 1);

  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(scenarioOf(hub, LOGIC).data, clean);

  await restore(client, prepared);
  assert.equal(scenarioOf(hub, LOGIC).data, passing);
  assert.deepEqual(diffHomeSnapshots(before, hub.snapshot()), []);
});

test("a new code whose info is not plain values says the name, description and start on boot after its write are unknown", async (t) => {
  const { hub, client } = await setup(t);
  const source = scenarioOf(hub, LOGIC).data;
  const prepared = await call(client, "prepare_native_change", {
    operation: "logic_source_update",
    target_ref: scenarioRef(LOGIC),
    source: source.replace(
      `name: "${LOGIC_NAME}"`,
      'name: "Защита " + "от протечки"',
    ),
    reason: "Собрать имя из частей",
  });
  assert.equal(prepared.status, "prepared");
  assert.deepEqual(prepared.code_sets, [
    { field: "name", from: LOGIC_NAME, unknown: true },
  ]);
  assert.equal(prepared.diff.editable_flags.to.name, null);
  assert.equal(prepared.warnings.length, 1);
  assert.deepEqual(hub.writes(), []);
});

// The warning says what is wrong with each value, so the agent can fix
// that one: a name built from parts, an info without onStart.
test("a new code whose info lacks onStart and builds its name from parts says why each is unknown", async (t) => {
  const { hub, client } = await setup(t);
  const source = scenarioOf(hub, LOGIC).data;
  assert.ok(source.includes("  onStart: false,\n"));
  const prepared = await call(client, "prepare_native_change", {
    operation: "logic_source_update",
    target_ref: scenarioRef(LOGIC),
    source: source
      .replace(`name: "${LOGIC_NAME}"`, 'name: "Защита " + "от протечки"')
      .replace("  onStart: false,\n", ""),
    reason: "Собрать имя из частей",
  });
  assert.deepEqual(prepared.code_sets, [
    { field: "name", from: LOGIC_NAME, unknown: true },
    { field: "on_start", from: false, unknown: true },
  ]);
  assert.equal(prepared.warnings.length, 1);
  assert.match(prepared.warnings[0], /info has no onStart/);
  assert.match(prepared.warnings[0], /info\.name is not a plain string/);
  assert.deepEqual(hub.writes(), []);
});

test("OnStart and Sync of a BLOCK and a GLOBAL, and Sync of a LOGIC, change through window_option and restore", async (t) => {
  const { hub, client } = await setup(t);
  const initial = hub.snapshot();
  const logicSource = scenarioOf(hub, LOGIC).data;
  const settings = [
    [BLOCK, "OnStart", "onStart"],
    [BLOCK, "Sync", "sync"],
    [GLOBAL, "OnStart", "onStart"],
    [GLOBAL, "Sync", "sync"],
    [LOGIC, "Sync", "sync"],
  ];
  const prepared = [];
  for (const [index, key, field] of settings) {
    const from = initial[`scenario/${index}/${field}`];
    assert.equal(typeof from, "boolean");
    const sentBefore = hub.requests.length;
    const switched = await change(client, index, key, !from);
    assert.deepEqual(switched.diff.value, {
      from,
      to: !from,
      kind: "boolValue",
    });
    assert.equal(scenarioOf(hub, index)[field], !from, `${index} ${key}`);
    assert.deepEqual(ignoredMetadataUpdates(hub, sentBefore), []);
    prepared.push(switched);
  }
  // A LOGIC's code does not set its sync: a code write keeps it.
  hub.request({ scenario: { update: { index: LOGIC, data: logicSource } } });
  assert.equal(scenarioOf(hub, LOGIC).sync, true);
  assert.deepEqual(
    changedKeys(initial, hub.snapshot()),
    settings.map(([index, , field]) => `scenario/${index}/${field}`).sort(),
  );

  for (const switched of prepared.reverse()) await restore(client, switched);
  assert.deepEqual(diffHomeSnapshots(initial, hub.snapshot()), []);
});

test("current name and flags come from the scenario, not from a LOGIC's window that kept older ones", async (t) => {
  const { hub, client } = await setup(t);
  // The app renamed it through the window, then its code was written
  // again with the old info.name: the scenario has that name back, the
  // window still shows the app's.
  ownerWritesWindow(hub, LOGIC, "Name", { stringValue: "Имя из приложения" });
  hub.request({
    scenario: {
      update: { index: LOGIC, data: scenarioOf(hub, LOGIC).data },
    },
  });
  assert.equal(scenarioOf(hub, LOGIC).name, LOGIC_NAME);
  assert.equal(storedWindowValue(hub, LOGIC, "Name"), "Имя из приложения");

  const entity = await call(client, "get_entity", {
    entity_ref: scenarioRef(LOGIC),
  });
  const shown = Object.fromEntries(
    entity.entity.metadata_options.map((option) => [
      option.key,
      option.configured_value,
    ]),
  );
  assert.deepEqual(shown, {
    Name: LOGIC_NAME,
    Desc: LOGIC_DESC,
    OnStart: false,
    Sync: false,
  });
});

test("built-in scenarios are refused before anything is sent", async (t) => {
  const { hub, client } = await setup(t);
  for (const [optionKey, value] of [
    ["Name", "Своё имя"],
    ["Desc", "Своё описание"],
    ["OnStart", false],
    ["Sync", true],
  ]) {
    for (const targetRef of [scenarioRef(BUILT_IN), windowRef(hub, BUILT_IN)]) {
      const refused = await refusal(client, "prepare_native_change", {
        operation: "window_option",
        target_ref: targetRef,
        option_key: optionKey,
        value,
        reason: "Владелец попросил",
      });
      assert.equal(
        refused.error.code,
        "predefined_scenario_read_only",
        `${optionKey} ${targetRef}`,
      );
    }
  }
  const contract = await refusal(client, "get_native_change_contract", {
    operation: "window_option",
    target_ref: scenarioRef(BUILT_IN),
    option_key: "Name",
  });
  assert.equal(contract.error.code, "predefined_scenario_read_only");
  assert.deepEqual(hub.writes(), []);
});

// The owner asks to turn a built-in scenario off: SprutHub's own scenario is
// not changed here, and the owner is told to switch it in the app.
test("a built-in scenario is not turned on or off, and it still reads as before", async (t) => {
  const { hub, client } = await setup(t);
  const refusals = [
    await refusal(client, "get_native_change_contract", {
      operation: "scenario_active",
      target_ref: scenarioRef(BUILT_IN),
    }),
    // The value it already has is refused too: no change would come of it,
    // and an "already as asked" would read as if this were possible.
    ...(await Promise.all(
      [false, true].map((value) =>
        refusal(client, "prepare_native_change", {
          operation: "scenario_active",
          target_ref: scenarioRef(BUILT_IN),
          value,
          reason: "Выключи плавное включение",
        }),
      ),
    )),
    // Through its options window it gets the same answer, not a pointer to
    // the operation that refuses it.
    await refusal(client, "prepare_native_change", {
      operation: "window_option",
      target_ref: windowRef(hub, BUILT_IN),
      option_key: "Active",
      value: false,
      reason: "Выключи плавное включение",
    }),
  ];
  for (const refused of refusals) {
    assert.equal(refused.error.code, "predefined_scenario_read_only");
    assert.match(refused.error.message, /nothing was sent/);
    assert.match(refused.error.message, /SprutHub app/);
  }
  assert.deepEqual(hub.writes(), []);
  assert.equal(scenarioOf(hub, BUILT_IN).active, true);

  const entity = await call(client, "get_entity", {
    entity_ref: scenarioRef(BUILT_IN),
  });
  assert.equal(entity.entity.name, "Плавное включение");
  assert.equal(entity.entity.active, true);
  const overview = await call(client, "home_overview", { list: "scenarios" });
  assert.equal(
    overview.scenarios.find(({ ref }) => ref === scenarioRef(BUILT_IN))?.name,
    "Плавное включение",
  );

  // Neither its window nor a refused run offers the switch it does not have.
  const window = await call(client, "get_entity", {
    entity_ref: windowRef(hub, BUILT_IN),
  });
  assert.deepEqual(
    window.entity.options.find(({ key }) => key === "Active").native_change,
    {
      native_write: true,
      supported: false,
      reason: "predefined_scenario_read_only",
    },
  );
  const run = await refusal(client, "prepare_native_change", {
    operation: "scenario_run",
    target_ref: scenarioRef(BUILT_IN),
    reason: "Запусти плавное включение",
  });
  assert.equal(run.error.code, "scenario_run_unverified_type");
  assert.doesNotMatch(run.error.message, /scenario_active/);
});

// The agent follows what a read offers: an offer on a built-in scenario's
// window would only lead to the refusal, so none is made.
test("nothing in a built-in scenario's options window is offered, and the window of an ordinary one still is", async (t) => {
  const { hub, client } = await setup(t);
  const window = hub.state.windows[scenarioOf(hub, BUILT_IN).optionsWindow];
  window.options.push({
    key: "Plugin",
    name: "Настройка расширения",
    type: "GenericBoolean",
    inputType: "CHECKBOX",
    read: true,
    write: true,
    disabled: false,
    value: { boolValue: false },
  });

  const builtIn = await call(client, "get_entity", {
    entity_ref: windowRef(hub, BUILT_IN),
  });
  const offered = builtIn.entity.options.filter(
    ({ native_change: nativeChange }) => nativeChange,
  );
  assert.deepEqual(offered.map(({ key }) => key).sort(), [
    "Active",
    "Desc",
    "Name",
    "OnStart",
    "Plugin",
    "Sync",
  ]);
  for (const { key, native_change: nativeChange } of offered) {
    assert.deepEqual(
      nativeChange,
      {
        native_write: true,
        supported: false,
        reason: "predefined_scenario_read_only",
      },
      key,
    );
  }

  // What the read says, prepare says: also for an option of no known meaning.
  const refused = await refusal(client, "prepare_native_change", {
    operation: "window_option",
    target_ref: windowRef(hub, BUILT_IN),
    option_key: "Plugin",
    value: true,
    reason: "Владелец попросил",
  });
  assert.equal(refused.error.code, "predefined_scenario_read_only");
  assert.deepEqual(hub.writes(), []);

  const ordinary = await call(client, "get_entity", {
    entity_ref: windowRef(hub, BLOCK),
  });
  const onStart = ordinary.entity.options.find(({ key }) => key === "OnStart");
  assert.equal(onStart.native_change.supported, true);
});

// «Выключи плавное включение» reached with window_option on the scenario ref:
// the answer is the built-in one, not a pointer to the operation that refuses.
test("window_option Active on a built-in scenario's ref answers as built-in", async (t) => {
  const { hub, client } = await setup(t);
  for (const name of ["get_native_change_contract", "prepare_native_change"]) {
    const refused = await refusal(client, name, {
      operation: "window_option",
      target_ref: scenarioRef(BUILT_IN),
      option_key: "Active",
      ...(name === "prepare_native_change"
        ? { value: false, reason: "Выключи плавное включение" }
        : {}),
    });
    assert.equal(refused.error.code, "predefined_scenario_read_only", name);
    assert.match(refused.error.message, /SprutHub app/);
  }
  assert.deepEqual(hub.writes(), []);

  // An ordinary scenario still hears where its on/off is.
  const ordinary = await refusal(client, "prepare_native_change", {
    operation: "window_option",
    target_ref: scenarioRef(BLOCK),
    option_key: "Active",
    value: false,
    reason: "Выключи",
  });
  assert.equal(ordinary.error.code, "unsupported_window_option");
  assert.match(ordinary.error.message, /scenario_active/);
});

const BUILT_IN_BLOCK = "23";

function builtInBlock() {
  return {
    index: BUILT_IN_BLOCK,
    name: "Встроенные действия",
    desc: "",
    type: "BLOCK",
    predefined: true,
    active: true,
    onStart: false,
    sync: false,
    data: {
      targets: [
        {
          type: "service",
          aId: 36,
          sId: 13,
          hs: "Fan",
          characteristics: [{ type: "set", cId: 14, hc: "On", value: "true" }],
        },
      ],
    },
  };
}

async function prepareBuiltInBlockEdit(client) {
  const read = await call(client, "get_entity", {
    entity_ref: scenarioRef(BUILT_IN_BLOCK),
    include: ["configuration"],
  });
  const data = structuredClone(read.entity.configuration.value);
  data.targets[0].characteristics[0].value = "false";
  return {
    operation: "block_data_update",
    target_ref: scenarioRef(BUILT_IN_BLOCK),
    data,
    reason: "Владелец попросил",
  };
}

function storedBlockWrites(hub) {
  return hub.writes().filter(({ method }) => method === "scenario.update");
}

// What an earlier version saved for a scenario, built-in all along: the change
// is made while the hub's scenario does not count as one, and then both the
// hub and the journal say it does.
async function journalAndHubCountAsBuiltIn(
  { hub, stateDirectory },
  index,
  builtIn,
) {
  scenarioOf(hub, index).predefined = builtIn;
  const journal = path.join(
    stateDirectory,
    (await readdir(stateDirectory)).find((name) =>
      /^automation-changes-\w+\.json$/.test(name),
    ),
  );
  const saved = await readFile(journal, "utf8");
  assert.match(saved, new RegExp(`"predefined": ${!builtIn}`));
  await writeFile(
    journal,
    saved.replaceAll(`"predefined": ${!builtIn}`, `"predefined": ${builtIn}`),
    { mode: 0o600 },
  );
}

test("the data of a built-in BLOCK is refused like the rest of it, and a change made before is still undone", async (t) => {
  const { hub, client, stateDirectory } = await setup(t, {
    extraScenarios: [builtInBlock()],
  });
  const edit = await prepareBuiltInBlockEdit(client);

  const refused = await refusal(client, "prepare_native_change", edit);
  assert.equal(refused.error.code, "predefined_scenario_read_only");
  assert.match(refused.error.message, /SprutHub app/);
  assert.deepEqual(hub.writes(), []);

  const countAsBuiltIn = (builtIn) =>
    journalAndHubCountAsBuiltIn(
      { hub, stateDirectory },
      BUILT_IN_BLOCK,
      builtIn,
    );
  scenarioOf(hub, BUILT_IN_BLOCK).predefined = false;
  const earlier = await call(client, "prepare_native_change", edit);
  assert.equal(earlier.status, "prepared", JSON.stringify(earlier));

  // Prepared then, not sent now.
  await countAsBuiltIn(true);
  const atApply = await refusal(client, "apply_native_change", {
    change_ref: earlier.change_ref,
  });
  assert.equal(atApply.error.code, "predefined_scenario_read_only");
  assert.deepEqual(hub.writes(), []);

  // Applied then: the agent's change does not stay in the home.
  await countAsBuiltIn(false);
  const applied = await call(client, "apply_native_change", {
    change_ref: earlier.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(storedBlockWrites(hub).length, 1);
  await countAsBuiltIn(true);
  await restore(client, earlier);
  assert.equal(storedBlockWrites(hub).length, 2);
  assert.equal(
    JSON.parse(scenarioOf(hub, BUILT_IN_BLOCK).data).targets[0]
      .characteristics[0].value,
    "true",
  );
});

function pauseOfBlockAction() {
  return {
    operation: "block_action_pause",
    target_ref: scenarioRef(BLOCK),
    action_pointer: "/targets/0/then/0",
    duration_seconds: 600,
    reason: "Не выключать свет десять минут",
  };
}

// «Не выключай свет десять минут» on a BLOCK that is SprutHub's own: a pause
// rewrites its data, so it is refused like any other change of it.
test("an action of a built-in BLOCK is not paused, also when prepared before, and nothing is sent", async (t) => {
  const { hub, client, stateDirectory } = await setup(t);
  scenarioOf(hub, BLOCK).predefined = true;

  for (const [name, args] of [
    ["get_native_change_contract", pauseOfBlockAction()],
    ["prepare_native_change", pauseOfBlockAction()],
    // An incomplete request gets the same answer, not a pointer to a retry.
    [
      "prepare_native_change",
      { ...pauseOfBlockAction(), action_pointer: undefined },
    ],
  ]) {
    const refused = await refusal(client, name, args);
    assert.equal(refused.error.code, "predefined_scenario_read_only", name);
    assert.match(refused.error.message, /SprutHub app/);
  }
  assert.deepEqual(hub.writes(), []);

  // Prepared when it did not count as built-in: not sent now, on any attempt.
  scenarioOf(hub, BLOCK).predefined = false;
  const prepared = await call(
    client,
    "prepare_native_change",
    pauseOfBlockAction(),
  );
  assert.equal(prepared.status, "prepared", JSON.stringify(prepared));
  await journalAndHubCountAsBuiltIn({ hub, stateDirectory }, BLOCK, true);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const refused = await refusal(client, "apply_native_change", {
      change_ref: prepared.change_ref,
    });
    assert.equal(refused.error.code, "predefined_scenario_read_only");
    assert.deepEqual(hub.writes(), []);
  }
  const read = await call(client, "get_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(read.status, "prepared");
  assert.equal(read.native_write_sent, false);
  assert.deepEqual(hub.writes(), []);
});

// The agent's pause does not stay in the home: taking it off leads the data
// back to what was stored, so it is not a new change of the scenario.
test("a pause already standing on a built-in BLOCK is still taken off", async (t) => {
  const { hub, client, stateDirectory } = await setup(t);
  const stored = JSON.parse(scenarioOf(hub, BLOCK).data);
  const prepared = await call(
    client,
    "prepare_native_change",
    pauseOfBlockAction(),
  );
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(storedBlockWrites(hub).length, 1);
  assert.notDeepEqual(JSON.parse(scenarioOf(hub, BLOCK).data), stored);

  await journalAndHubCountAsBuiltIn({ hub, stateDirectory }, BLOCK, true);
  await restore(client, prepared);
  assert.equal(storedBlockWrites(hub).length, 2);
  assert.deepEqual(JSON.parse(scenarioOf(hub, BLOCK).data), stored);
});

// A refusal that names another write would only lead to this answer one call
// later, so on a built-in scenario this answer comes first: on the LOGIC every
// built-in scenario of an observed hub is, and on a BLOCK.
test("a built-in scenario answers as built-in whatever else the request holds", async (t) => {
  const { hub, client } = await setup(t, {
    extraScenarios: [builtInBlock()],
  });
  const extras = [
    {},
    { active: false },
    { on_start: true },
    { sync: true },
    { name: "Своё имя" },
    { description: "Своё описание" },
  ];
  const data = builtInBlock().data;
  data.targets[0].characteristics[0].value = "false";
  for (const index of [BUILT_IN, BUILT_IN_BLOCK]) {
    const target_ref = scenarioRef(index);
    const reason = "Владелец попросил";
    const requests = [
      ...extras.flatMap((extra) => [
        { operation: "block_data_update", target_ref, reason, data, ...extra },
        { operation: "block_data_update", target_ref, reason, ...extra },
        {
          operation: "logic_source_update",
          target_ref,
          reason,
          source: "function trigger() {}",
          ...extra,
        },
      ]),
      { operation: "scenario_active", target_ref, reason, active: false },
    ];
    for (const request of requests) {
      const refused = await refusal(client, "prepare_native_change", request);
      const { data: _data, ...shown } = request;
      assert.equal(
        refused.error.code,
        "predefined_scenario_read_only",
        JSON.stringify(shown),
      );
      assert.match(refused.error.message, /SprutHub app/);
      assert.equal(refused.next, undefined, JSON.stringify(shown));
    }
    const contract = await refusal(client, "get_native_change_contract", {
      operation: "logic_source_update",
      target_ref,
    });
    assert.equal(contract.error.code, "predefined_scenario_read_only");
  }
  assert.deepEqual(hub.writes(), []);
});

// The same requests on the owner's own scenarios still say where each belongs.
test("an ordinary scenario still hears where such a request belongs", async (t) => {
  const { hub, client } = await setup(t);
  const reason = "Владелец попросил";
  const blockUpdate = { operation: "block_data_update", reason };
  const logicUpdate = {
    operation: "logic_source_update",
    reason,
    source: "function trigger() {}",
  };
  for (const [index, request, code, next] of [
    [
      BLOCK,
      { ...blockUpdate, active: false },
      "unsupported_block_flags",
      { operation: "scenario_active" },
    ],
    [
      BLOCK,
      { ...blockUpdate, on_start: true },
      "unsupported_block_flags",
      { operation: "window_option", option_key: "OnStart" },
    ],
    [
      BLOCK,
      { ...blockUpdate, sync: true },
      "unsupported_block_flags",
      { operation: "window_option", option_key: "Sync" },
    ],
    [
      BLOCK,
      { ...blockUpdate, name: "Другое имя" },
      "unsupported_block_metadata",
      { operation: "window_option", option_key: "Name" },
    ],
    [
      LOGIC,
      { ...logicUpdate, name: "Другое имя" },
      "unsupported_logic_metadata",
      { operation: "logic_source_update" },
    ],
    [
      LOGIC,
      { ...logicUpdate, sync: true },
      "unsupported_logic_metadata",
      { operation: "window_option", option_key: "Sync" },
    ],
    [
      LOGIC,
      { ...logicUpdate, active: false },
      "unsupported_logic_metadata",
      { operation: "scenario_active" },
    ],
    [
      GLOBAL,
      { ...logicUpdate, on_start: true },
      "unsupported_logic_metadata",
      { operation: "window_option", option_key: "OnStart" },
    ],
  ]) {
    const target_ref = scenarioRef(index);
    const refused = await refusal(client, "prepare_native_change", {
      ...request,
      target_ref,
    });
    assert.equal(refused.error.code, code, JSON.stringify(request));
    assert.equal(refused.next.tool, "get_native_change_contract");
    assert.deepEqual(refused.next.arguments, { ...next, target_ref });
  }

  // An on/off in the wrong field is answered with the call that does it, and
  // that call works.
  const wrongField = await refusal(client, "prepare_native_change", {
    operation: "scenario_active",
    target_ref: scenarioRef(BLOCK),
    active: false,
    reason,
  });
  assert.equal(wrongField.error.code, "invalid_native_value");
  assert.equal(wrongField.next.tool, "prepare_native_change");
  assert.equal(wrongField.next.arguments.value, false);
  const prepared = await call(
    client,
    "prepare_native_change",
    wrongField.next.arguments,
  );
  assert.equal(prepared.status, "prepared", JSON.stringify(prepared));
  assert.deepEqual(hub.writes(), []);
});

// What an earlier version, which took built-in scenarios, saved: the change
// is made while the hub's scenario does not yet count as built-in.
async function prepareBuiltInActive(hub, client) {
  scenarioOf(hub, BUILT_IN).predefined = false;
  const prepared = await call(client, "prepare_native_change", {
    operation: "scenario_active",
    target_ref: scenarioRef(BUILT_IN),
    value: false,
    reason: "Выключи плавное включение",
  });
  assert.equal(prepared.status, "prepared");
  return prepared;
}

function activeWrites(hub) {
  return hub
    .writes()
    .filter(({ method }) => method === "window.update")
    .map(({ params }) => params.window.update.options);
}

test("a change an earlier version prepared on a built-in scenario is refused at apply with nothing sent", async (t) => {
  const { hub, client } = await setup(t);
  const prepared = await prepareBuiltInActive(hub, client);
  scenarioOf(hub, BUILT_IN).predefined = true;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const refused = await refusal(client, "apply_native_change", {
      change_ref: prepared.change_ref,
    });
    assert.equal(refused.error.code, "predefined_scenario_read_only");
    assert.deepEqual(hub.writes(), []);
  }
  assert.equal(scenarioOf(hub, BUILT_IN).active, true);

  const read = await call(client, "get_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(read.status, "prepared");
  assert.equal(read.native_write_sent, false);
  assert.deepEqual(hub.writes(), []);
});

// The write this undoes was confirmed on this very scenario by scenario.get
// and its window, so the agent's change does not stay in the home for the
// owner to find.
test("a change an earlier version applied to a built-in scenario is still read and undone", async (t) => {
  const { hub, client } = await setup(t);
  const prepared = await prepareBuiltInActive(hub, client);
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied");
  assert.equal(scenarioOf(hub, BUILT_IN).active, false);
  scenarioOf(hub, BUILT_IN).predefined = true;

  const read = await call(client, "get_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(read.status, "applied");
  assert.deepEqual(read.observed_value, { value: false, kind: "boolValue" });
  assert.equal(read.verification.fresh, true);

  // The hub refuses: said as it is, and the change can be undone later.
  hub.refuseNext("window.update", { code: -32603, message: "Internal error" });
  const refused = await refusal(client, "restore_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(refused.hub_effect, "not_applied");
  assert.equal(scenarioOf(hub, BUILT_IN).active, false);

  await restore(client, prepared);
  assert.equal(scenarioOf(hub, BUILT_IN).active, true);
  assert.deepEqual(activeWrites(hub).at(-1), [
    { key: "Active", value: { boolValue: true } },
  ]);
});

test("an unknown write to a built-in scenario is settled by reads and never sent again", async (t) => {
  const { hub, client } = await setup(t);
  const prepared = await prepareBuiltInActive(hub, client);
  hub.loseNext("window.update");
  const lost = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(lost.status, "uncertain");
  scenarioOf(hub, BUILT_IN).predefined = true;
  const sent = activeWrites(hub).length;

  const refused = await refusal(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(refused.error.code, "predefined_scenario_read_only");
  assert.equal(activeWrites(hub).length, sent);
  assert.equal(scenarioOf(hub, BUILT_IN).active, true);

  // It turns out to have reached the hub after all.
  ownerWritesWindow(hub, BUILT_IN, "Active", { boolValue: false });
  const settled = await call(client, "get_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(settled.status, "applied");
  await restore(client, prepared);
  assert.equal(scenarioOf(hub, BUILT_IN).active, true);
});

test("a scenario's options window written by its window ref points to the scenario ref", async (t) => {
  const { hub, client } = await setup(t);
  for (const [index, optionKey, value] of [
    [BLOCK, "Name", "Другое имя"],
    [BLOCK, "OnStart", true],
    [GLOBAL, "Name", "Другое имя"],
    [GLOBAL, "OnStart", true],
    [LOGIC, "Sync", true],
  ]) {
    const refused = await refusal(client, "prepare_native_change", {
      operation: "window_option",
      target_ref: windowRef(hub, index),
      option_key: optionKey,
      value,
      reason: "Владелец попросил",
    });
    assert.equal(refused.error.code, "scenario_owner_required");
    assert.deepEqual(refused.next.arguments, {
      operation: "window_option",
      target_ref: scenarioRef(index),
      option_key: optionKey,
    });
  }
  assert.deepEqual(hub.writes(), []);
});

// The agent's own changes of one scenario form one chain: a later one in
// effect makes an earlier one name it (later_owned_change) instead of
// counting as a change by hand, and undoing them newest first puts the
// scenario back.

async function codeUpdate(client, source, reason) {
  const prepared = await call(client, "prepare_native_change", {
    operation: "logic_source_update",
    target_ref: scenarioRef(LOGIC),
    source,
    reason,
  });
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  return prepared;
}

function writesSince(hub, from) {
  return hub.requests.slice(from).filter(({ write }) => write);
}

function assertNamesLater(result, later) {
  assert.equal(result.status, "conflict", JSON.stringify(result));
  assert.equal(result.conflict_reason, "later_owned_change");
  assert.equal(result.restore_first_change_ref, later.change_ref);
  assert.equal(result.manual_change_observed, undefined);
}

test("a LOGIC renamed in its code and then described in its code: the rename names the later edit, and «верни как было» puts both back", async (t) => {
  const { hub, client } = await setup(t);
  const initial = hub.snapshot();
  const source = scenarioOf(hub, LOGIC).data;
  const renamed = await codeUpdate(
    client,
    source.replace(`name: "${LOGIC_NAME}"`, 'name: "Протечка под мойкой"'),
    "Переименовать",
  );
  const described = await codeUpdate(
    client,
    scenarioOf(hub, LOGIC).data.replace(
      `description: "${LOGIC_DESC}"`,
      'description: "Новое описание"',
    ),
    "Новое описание",
  );
  assert.equal(scenarioOf(hub, LOGIC).name, "Протечка под мойкой");
  assert.equal(scenarioOf(hub, LOGIC).desc, "Новое описание");

  let sentBefore = hub.requests.length;
  assertNamesLater(
    await call(client, "restore_native_change", {
      change_ref: renamed.change_ref,
    }),
    described,
  );
  assert.deepEqual(writesSince(hub, sentBefore), []);

  sentBefore = hub.requests.length;
  const undone = await call(client, "restore_native_change", {
    change_refs: [renamed.change_ref, described.change_ref],
  });
  assert.equal(undone.status, "ok", JSON.stringify(undone.results));
  assert.deepEqual(
    undone.results.map(({ change_ref: ref, status }) => [ref, status]),
    [
      [described.change_ref, "restored"],
      [renamed.change_ref, "restored"],
    ],
  );
  assert.notDeepEqual(writesSince(hub, sentBefore), []);
  assert.deepEqual(diffHomeSnapshots(initial, hub.snapshot()), []);
  assert.equal(scenarioOf(hub, LOGIC).data, source);
});

test("a BLOCK's data change and its OnStart, Sync and Name changes are prepared on one baseline and undone in any order", async (t) => {
  const { hub, client } = await setup(t);
  const initial = hub.snapshot();
  const data = JSON.parse(scenarioOf(hub, BLOCK).data);
  data.targets[0].then[1].characteristics[1].value = "20";
  const dataChange = await call(client, "prepare_native_change", {
    operation: "block_data_update",
    target_ref: scenarioRef(BLOCK),
    data,
    reason: "Ночник ярче",
  });
  const onStart = await change(client, BLOCK, "OnStart", true);
  const sync = await change(client, BLOCK, "Sync", true);
  const renamed = await change(client, BLOCK, "Name", "Ночь");

  // Prepared before the flags and name changed, the data change still
  // applies: it writes only data.
  const applied = await call(client, "apply_native_change", {
    change_ref: dataChange.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));

  // Undone oldest first: each puts back only its own field.
  for (const prepared of [onStart, sync, renamed]) {
    await restore(client, prepared);
  }
  await restore(client, dataChange);
  assert.deepEqual(diffHomeSnapshots(initial, hub.snapshot()), []);

  // Applied in the other order and undone flags first.
  const later = await call(client, "prepare_native_change", {
    operation: "block_data_update",
    target_ref: scenarioRef(BLOCK),
    data,
    reason: "Ночник ярче",
  });
  const onStartAgain = await change(client, BLOCK, "OnStart", true);
  assert.equal(
    (
      await call(client, "apply_native_change", {
        change_ref: later.change_ref,
      })
    ).status,
    "applied",
  );
  await restore(client, onStartAgain);
  await restore(client, later);
  assert.deepEqual(diffHomeSnapshots(initial, hub.snapshot()), []);
});

test("a LOGIC's Sync, which its code does not set, and a code edit are prepared on one baseline and undone in any order", async (t) => {
  const { hub, client } = await setup(t);
  const initial = hub.snapshot();
  const code = await call(client, "prepare_native_change", {
    operation: "logic_source_update",
    target_ref: scenarioRef(LOGIC),
    source: scenarioOf(hub, LOGIC).data.replace(
      'log("Протечка: розетка чайника отключена")',
      'log("Протечка: розетка отключена")',
    ),
    reason: "Короче запись в журнале",
  });
  const sync = await change(client, LOGIC, "Sync", true);
  const applied = await call(client, "apply_native_change", {
    change_ref: code.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  await restore(client, sync);
  await restore(client, code);
  assert.deepEqual(diffHomeSnapshots(initial, hub.snapshot()), []);
});

// A BLOCK the agent creates in the tests below: the bathroom light on
// motion.
function bathroomLightRule() {
  return {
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
              aId: 38,
              sId: 13,
              cId: 14,
              hs: "MotionSensor",
              hc: "MotionDetected",
              cond: "=",
              value: "true",
              trigger: true,
              time: 0,
              timeCond: "",
            },
          ],
        },
        // biome-ignore lint/suspicious/noThenProperty: SprutHub's native BLOCK schema requires this key.
        then: [
          {
            type: "service",
            aId: 35,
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
  };
}

function createBathroomRule(client) {
  return call(client, "prepare_native_change", {
    operation: "block_create",
    target_ref: homeRef,
    name: "Свет в ванной по движению",
    description: "Включает свет в ванной при движении",
    active: false,
    on_start: false,
    sync: false,
    data: bathroomLightRule(),
    reason: "Включать свет в ванной при движении",
  });
}

test("undo of a created BLOCK or LOGIC names the agent's later rename, and both together are undone", async (t) => {
  const { hub, client } = await setup(t);
  const initial = hub.snapshot();
  const createdBlock = await createBathroomRule(client);
  const createdLogic = await call(client, "prepare_native_change", {
    operation: "logic_source_create",
    target_ref: `${homeRef}/accessory/34/service/13`,
    name: "Журнал",
    description: "Пишет в журнал",
    active: false,
    on_start: false,
    sync: false,
    source: [
      "info = {",
      '  name: "Журнал",',
      '  description: "Пишет в журнал",',
      "  onStart: false,",
      "  sourceServices: [HS.Lightbulb],",
      "  sourceCharacteristics: [HC.On],",
      "};",
      'function trigger() { log("свет"); }',
    ].join("\n"),
    reason: "Журнал света",
  });
  const indexes = [];
  for (const created of [createdBlock, createdLogic]) {
    const applied = await call(client, "apply_native_change", {
      change_ref: created.change_ref,
    });
    assert.equal(applied.status, "applied", JSON.stringify(applied));
    indexes.push(applied.scenario_ref.split("/").at(-1));
  }
  // The BLOCK is renamed in its options window, the LOGIC in its code.
  const renames = [await change(client, indexes[0], "Name", "Новое имя")];
  const logicRename = await call(client, "prepare_native_change", {
    operation: "logic_source_update",
    target_ref: scenarioRef(indexes[1]),
    source: scenarioOf(hub, indexes[1]).data.replace(
      'name: "Журнал"',
      'name: "Новое имя"',
    ),
    reason: "Переименовать",
  });
  const applied = await call(client, "apply_native_change", {
    change_ref: logicRename.change_ref,
  });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(scenarioOf(hub, indexes[1]).name, "Новое имя");
  renames.push(logicRename);

  for (const [created, renamed] of [
    [createdBlock, renames[0]],
    [createdLogic, renames[1]],
  ]) {
    const sentBefore = hub.requests.length;
    const alone = await call(client, "restore_native_change", {
      change_ref: created.change_ref,
    });
    assert.equal(alone.status, "conflict", JSON.stringify(alone));
    assert.equal(alone.conflict_reason, "later_owned_change");
    assert.equal(alone.restore_first_change_ref, renamed.change_ref);
    assert.deepEqual(writesSince(hub, sentBefore), []);
  }

  const undone = await call(client, "restore_native_change", {
    change_refs: [
      createdBlock.change_ref,
      createdLogic.change_ref,
      ...renames.map(({ change_ref: ref }) => ref),
    ],
  });
  assert.equal(undone.status, "ok", JSON.stringify(undone.results));
  assert.deepEqual(diffHomeSnapshots(initial, hub.snapshot()), []);
});

// The chain does not hide a change by hand: once the owner changed the
// scenario after the agent's later change, both are left as they are.
test("an owner's edit after the agent's later change of a LOGIC stays a change by hand for both changes", async (t) => {
  const { hub, client } = await setup(t);
  const source = scenarioOf(hub, LOGIC).data;
  const renamed = await codeUpdate(
    client,
    source.replace(`name: "${LOGIC_NAME}"`, 'name: "Протечка под мойкой"'),
    "Переименовать",
  );
  const described = await codeUpdate(
    client,
    scenarioOf(hub, LOGIC).data.replace(
      `description: "${LOGIC_DESC}"`,
      'description: "Новое описание"',
    ),
    "Новое описание",
  );
  ownerWritesWindow(hub, LOGIC, "Desc", { stringValue: "Описание владельца" });

  const sentBefore = hub.requests.length;
  for (const prepared of [renamed, described]) {
    const refused = await call(client, "restore_native_change", {
      change_ref: prepared.change_ref,
    });
    assert.equal(refused.status, "conflict", JSON.stringify(refused));
    assert.equal(refused.conflict_reason, "manual_change");
  }
  assert.deepEqual(writesSince(hub, sentBefore), []);
  assert.equal(scenarioOf(hub, LOGIC).desc, "Описание владельца");
  assert.equal(scenarioOf(hub, LOGIC).name, "Протечка под мойкой");
});

test("a created BLOCK whose data the owner edited after the agent's rename is named as changed by hand", async (t) => {
  const { hub, client } = await setup(t);
  const created = await createBathroomRule(client);
  const applied = await call(client, "apply_native_change", {
    change_ref: created.change_ref,
  });
  const index = applied.scenario_ref.split("/").at(-1);
  const renamed = await change(client, index, "Name", "Новое имя");
  const data = JSON.parse(scenarioOf(hub, index).data);
  data.targets[0].then_delay = 5_000;
  hub.request({
    scenario: { update: { index, data: JSON.stringify(data) } },
  });

  const sentBefore = hub.requests.length;
  const refused = await call(client, "restore_native_change", {
    change_ref: created.change_ref,
  });
  assert.equal(refused.status, "conflict", JSON.stringify(refused));
  assert.equal(refused.conflict_reason, "manual_change");
  assert.deepEqual(writesSince(hub, sentBefore), []);

  // Together: the rename goes back, the edited BLOCK stays.
  const undone = await call(client, "restore_native_change", {
    change_refs: [created.change_ref, renamed.change_ref],
  });
  assert.deepEqual(
    undone.results.map(({ change_ref: ref, status, reason }) => [
      ref,
      status,
      reason,
    ]),
    [
      [renamed.change_ref, "restored", undefined],
      [created.change_ref, "skipped", "changed_since"],
    ],
  );
  assert.equal(scenarioOf(hub, index).name, "Свет в ванной по движению");
});

test("the owner's rename back to the agent's earlier name is a change by hand of the later rename", async (t) => {
  const { hub, client } = await setup(t);
  const first = await change(client, BLOCK, "Name", "Ночь");
  ownerWritesWindow(hub, BLOCK, "Name", { stringValue: "Ночной свет" });
  const second = await change(client, BLOCK, "Name", "Ночь, свет");
  ownerWritesWindow(hub, BLOCK, "Name", { stringValue: "Ночь" });

  const sentBefore = hub.requests.length;
  const refused = await call(client, "restore_native_change", {
    change_ref: second.change_ref,
  });
  assert.equal(refused.status, "conflict", JSON.stringify(refused));
  assert.notEqual(refused.restore_first_change_ref, first.change_ref);
  assert.equal(refused.manual_change_observed, true);
  assert.deepEqual(writesSince(hub, sentBefore), []);
});

// A setting write whose request was lost leaves its scenario as it was; it
// does not stop the agent's other changes of the scenario from being
// undone, and the undo does not send the lost write.
test("after a BLOCK's Sync write is lost, «верни как было» puts back its rename and does not write Sync", async (t) => {
  const { hub, client } = await setup(t);
  const initial = hub.snapshot();
  const renamed = await change(client, BLOCK, "Name", "Ночь");
  const sync = await call(client, "prepare_native_change", {
    operation: "window_option",
    target_ref: scenarioRef(BLOCK),
    option_key: "Sync",
    value: true,
    reason: "Владелец попросил",
  });
  hub.loseNext("window.update");
  const lost = await client.callTool({
    name: "apply_native_change",
    arguments: { change_ref: sync.change_ref },
  });
  assert.notEqual(lost.structuredContent.status, "applied");
  assert.equal(scenarioOf(hub, BLOCK).sync, false);
  const read = await call(client, "get_native_change", {
    change_ref: sync.change_ref,
  });
  assert.notEqual(read.status, "applied");

  const sentBefore = hub.requests.length;
  const undone = await call(client, "restore_native_change", {
    change_refs: [renamed.change_ref, sync.change_ref],
  });
  const results = Object.fromEntries(
    undone.results.map((item) => [item.change_ref, item]),
  );
  assert.equal(
    results[renamed.change_ref].status,
    "restored",
    JSON.stringify(undone.results),
  );
  assert.deepEqual(
    writesSince(hub, sentBefore).map(({ params }) => params.window.update),
    [
      {
        windowKey: scenarioOf(hub, BLOCK).optionsWindow,
        options: [
          {
            key: "Name",
            value: { stringValue: initial[`scenario/${BLOCK}/name`] },
          },
        ],
      },
    ],
  );
  assert.deepEqual(diffHomeSnapshots(initial, hub.snapshot()), []);
});

// Owner hub, 2026-12-22 (research/protocol/2026-12-22-live-outcomes.md): a
// countdown under way is dropped by a write of the scenario's data, by turning
// it off and by deleting it, and the light it was to turn off stays on. The
// hub does not show whether one is under way.
const CORRIDOR = "3";
const CORRIDOR_LAMP_ON = `${homeRef}/accessory/14/service/13/characteristic/14`;

async function prepareOn(client, operation, targetRef, input = {}) {
  const prepared = await call(client, "prepare_native_change", {
    operation,
    target_ref: targetRef,
    reason: "Владелец попросил",
    ...input,
  });
  assert.equal(prepared.status, "prepared", JSON.stringify(prepared));
  return prepared;
}

function apply(client, { change_ref }) {
  return call(client, "apply_native_change", { change_ref });
}

test("changing, turning off or deleting a scenario with a delay says a countdown may be lost and names what it was to switch", async (t) => {
  const { hub, client } = await setup(t);
  const target = scenarioRef(CORRIDOR);
  const data = JSON.parse(scenarioOf(hub, CORRIDOR).data);
  data.targets[0].then[1].time = 180_000;
  for (const [operation, input] of [
    ["block_data_update", { data }],
    ["scenario_active", { value: false }],
    ["scenario_delete", {}],
  ]) {
    const prepared = await prepareOn(client, operation, target, input);
    // Neither a question to the owner nor a refusal.
    assert.equal(prepared.tell_owner, undefined, operation);
    assert.equal(prepared.next?.tool, "apply_native_change", operation);
    const applied = await apply(client, prepared);
    assert.equal(applied.status, "applied", operation);
    for (const answer of [prepared, applied]) {
      assert.match(answer.running_delay?.message ?? "", /delay/i, operation);
      assert.deepEqual(
        answer.running_delay.targets,
        [CORRIDOR_LAMP_ON],
        operation,
      );
    }
    if (operation !== "scenario_delete") {
      await call(client, "restore_native_change", {
        change_ref: prepared.change_ref,
      });
    }
  }
});

test("a repeated branch counts as a delay; a scenario without either, or one being turned on, says nothing", async (t) => {
  const { hub, client } = await setup(t);
  const scenario = scenarioOf(hub, BLOCK);
  const plain = await prepareOn(client, "scenario_active", scenarioRef(BLOCK), {
    value: false,
  });
  assert.equal(plain.running_delay, undefined);

  const data = JSON.parse(scenario.data);
  data.targets.find(({ type }) => type === "if").then_delay = 60_000;
  scenario.data = JSON.stringify(data);
  const off = await prepareOn(client, "scenario_active", scenarioRef(BLOCK), {
    value: false,
  });
  assert.ok(off.running_delay?.targets.length > 0, JSON.stringify(off));
  await apply(client, off);
  const on = await prepareOn(client, "scenario_active", scenarioRef(BLOCK), {
    value: true,
  });
  assert.equal(on.running_delay, undefined);
});

test("a logic assigned to a device is off until turned on, and the answer leads there", async (t) => {
  const { hub, client } = await setup(t);
  hub.state.logics = [];
  const logicRef = `${homeRef}/accessory/23/service/13/logic/${LOGIC}`;
  const assigned = await apply(
    client,
    await prepareOn(client, "logic_assignment", logicRef),
  );
  assert.equal(assigned.status, "applied");
  assert.match(assigned.message ?? "", /off/);
  assert.equal(assigned.next?.tool, "prepare_native_change");
  const { operation, ...input } = assigned.next.arguments;
  assert.equal(operation, "logic_active");
  const on = await apply(
    client,
    await call(client, "prepare_native_change", { operation, ...input }),
  );
  assert.equal(on.status, "applied");
  assert.equal(on.next, undefined);
  assert.equal(hub.state.logics[0].active, true);

  const later = await call(client, "get_native_change", {
    change_ref: assigned.change_ref,
  });
  assert.equal(later.next, undefined, "it is on by now");
});

test("a logic turned on while its LOGIC scenario is off says it does not work and leads to the scenario", async (t) => {
  const { hub, client } = await setup(t);
  hub.state.logics = [{ aId: 23, sId: 13, type: LOGIC, active: false }];
  scenarioOf(hub, LOGIC).active = false;
  const logicRef = `${homeRef}/accessory/23/service/13/logic/${LOGIC}`;
  const prepared = await prepareOn(client, "logic_active", logicRef, {
    value: true,
  });
  assert.match(prepared.message ?? "", /scenario/);
  const applied = await apply(client, prepared);
  assert.equal(applied.status, "applied");
  assert.match(applied.message ?? "", /scenario/);
  assert.equal(applied.next?.arguments.operation, "scenario_active");
  await apply(
    client,
    await call(client, "prepare_native_change", applied.next.arguments),
  );
  assert.equal(scenarioOf(hub, LOGIC).active, true);
  const later = await call(client, "get_native_change", {
    change_ref: prepared.change_ref,
  });
  assert.equal(later.message, undefined, "its scenario is on by now");
});

test("the undo of a deleted LOGIC leads to assigning it to its device again", async (t) => {
  const { hub, client } = await setup(t);
  const deleted = await prepareOn(
    client,
    "scenario_delete",
    scenarioRef(LOGIC),
  );
  await apply(client, deleted);
  const restored = await call(client, "restore_native_change", {
    change_ref: deleted.change_ref,
  });
  assert.equal(restored.status, "restored");
  assert.equal(restored.next?.arguments.operation, "logic_assignment");
  await apply(
    client,
    await call(client, "prepare_native_change", restored.next.arguments),
  );
  const recreated = hub.state.scenarios.find(({ name }) => name === LOGIC_NAME);
  assert.deepEqual(
    hub.state.logics.map(({ aId, sId, type }) => ({ aId, sId, type })),
    [{ aId: 23, sId: 13, type: recreated.index }],
  );
});

test("a GLOBAL turned off says its functions stay until the hub restarts", async (t) => {
  const { client } = await setup(t);
  const prepared = await prepareOn(
    client,
    "scenario_active",
    scenarioRef(GLOBAL),
    { value: false },
  );
  const applied = await apply(client, prepared);
  assert.equal(applied.status, "applied");
  for (const answer of [prepared, applied]) {
    assert.match(answer.message ?? "", /until the hub restarts/);
  }
});

test("«верни как было» for several changes keeps what each undo says on its own, also when repeated", async (t) => {
  const { hub, client } = await setup(t);
  const data = JSON.parse(scenarioOf(hub, CORRIDOR).data);
  data.targets[0].then[1].time = 180_000;
  const edited = await prepareOn(
    client,
    "block_data_update",
    scenarioRef(CORRIDOR),
    { data },
  );
  await apply(client, edited);
  const deleted = await prepareOn(
    client,
    "scenario_delete",
    scenarioRef(LOGIC),
  );
  await apply(client, deleted);
  const together = {
    change_refs: [edited.change_ref, deleted.change_ref],
  };
  for (const note of [undefined, "already_restored"]) {
    const { results } = await call(client, "restore_native_change", together);
    const of = ({ change_ref: ref }) =>
      results.find((item) => item.change_ref === ref);
    assert.equal(of(edited).status, "restored");
    assert.equal(of(edited).note, note);
    assert.deepEqual(of(edited).running_delay?.targets, [CORRIDOR_LAMP_ON]);
    assert.equal(of(deleted).note, note);
    assert.equal(of(deleted).next?.arguments.operation, "logic_assignment");
    assert.equal(of(deleted).not_restored?.logic_assignments.length, 1);
  }
});

// Edits the saved record of a change as an earlier version would have left it.
async function editJournal(stateDirectory, { change_ref: ref }, edit) {
  const journal = path.join(
    stateDirectory,
    (await readdir(stateDirectory)).find((name) =>
      /^automation-changes-\w+\.json$/.test(name),
    ),
  );
  const saved = JSON.parse(await readFile(journal, "utf8"));
  edit(saved.changes[ref.split("/").at(-1)]);
  await writeFile(journal, JSON.stringify(saved), { mode: 0o600 });
}

function addRepeat(hub) {
  const scenario = scenarioOf(hub, BLOCK);
  const data = JSON.parse(scenario.data);
  data.targets.find(({ type }) => type === "if").then_delay = 60_000;
  scenario.data = JSON.stringify(data);
}

test("a delay added after a scenario's switch was prepared is named when it is turned off, by apply or by undo", async (t) => {
  const { hub, client } = await setup(t);
  const off = await prepareOn(client, "scenario_active", scenarioRef(BLOCK), {
    value: false,
  });
  assert.equal(off.running_delay, undefined);
  const plain = scenarioOf(hub, BLOCK).data;
  addRepeat(hub);
  const turnedOff = await apply(client, off);
  assert.equal(turnedOff.status, "applied");
  assert.ok(turnedOff.running_delay?.targets.length > 0);

  scenarioOf(hub, BLOCK).data = plain;
  const on = await prepareOn(client, "scenario_active", scenarioRef(BLOCK), {
    value: true,
  });
  await apply(client, on);
  addRepeat(hub);
  const undone = await call(client, "restore_native_change", {
    change_ref: on.change_ref,
  });
  assert.equal(undone.status, "restored");
  assert.ok(undone.running_delay?.targets.length > 0);
});

test("a switch prepared by an earlier version warns of a delay and of a GLOBAL's functions too", async (t) => {
  const { hub, client, stateDirectory } = await setup(t);
  addRepeat(hub);
  for (const [index, expected] of [
    [BLOCK, ({ running_delay: delay }) => delay?.targets.length > 0],
    [GLOBAL, ({ message }) => /until the hub restarts/.test(message ?? "")],
  ]) {
    const off = await prepareOn(client, "scenario_active", scenarioRef(index), {
      value: false,
    });
    await editJournal(stateDirectory, off, (stored) => {
      delete stored.scenario_type;
      delete stored.delayed_targets;
    });
    const applied = await apply(client, off);
    assert.equal(applied.status, "applied");
    assert.ok(expected(applied), JSON.stringify(applied));
  }
});

test("a logic already assigned but off leads to turning it on; one that is on says nothing", async (t) => {
  const { hub, client } = await setup(t);
  const logicRef = `${homeRef}/accessory/23/service/13/logic/${LOGIC}`;
  const again = () =>
    call(client, "prepare_native_change", {
      operation: "logic_assignment",
      target_ref: logicRef,
      reason: "Владелец попросил",
    });
  hub.state.logics = [{ aId: 23, sId: 13, type: LOGIC, active: false }];
  const off = await again();
  assert.equal(off.status, "already_desired");
  assert.match(off.message ?? "", /off/);
  assert.equal(off.next?.arguments.operation, "logic_active");
  hub.state.logics[0].active = true;
  const on = await again();
  assert.equal(on.status, "already_desired");
  assert.equal(on.next, undefined);
});

test("an undo that turns a logic on while its LOGIC scenario is off leads to the scenario", async (t) => {
  const { hub, client } = await setup(t);
  hub.state.logics = [{ aId: 23, sId: 13, type: LOGIC, active: true }];
  const off = await prepareOn(
    client,
    "logic_active",
    `${homeRef}/accessory/23/service/13/logic/${LOGIC}`,
    { value: false },
  );
  await apply(client, off);
  scenarioOf(hub, LOGIC).active = false;
  const undone = await call(client, "restore_native_change", {
    change_ref: off.change_ref,
  });
  assert.equal(undone.status, "restored");
  assert.equal(hub.state.logics[0].active, true);
  assert.match(undone.message ?? "", /scenario/);
  assert.equal(undone.next?.arguments.operation, "scenario_active");
});

test("the undo of a LOGIC deleted while off says its devices can be assigned only once it is on", async (t) => {
  const { hub, client } = await setup(t);
  scenarioOf(hub, LOGIC).active = false;
  const deleted = await prepareOn(
    client,
    "scenario_delete",
    scenarioRef(LOGIC),
  );
  await apply(client, deleted);
  const undone = await call(client, "restore_native_change", {
    change_ref: deleted.change_ref,
  });
  assert.equal(undone.status, "restored");
  assert.equal(undone.not_restored?.logic_assignments.length, 1);
  assert.match(undone.message ?? "", /scenario_active/);
  assert.equal(undone.next, undefined, "it was off before too");
});

test("what a switch dropped is what the scenario held at that write: later edits of it and later reads change nothing", async (t) => {
  const { hub, client, stateDirectory } = await setup(t);
  const plain = scenarioOf(hub, BLOCK).data;
  const read = ({ change_ref }) =>
    call(client, "get_native_change", { change_ref });
  const switched = async (value) => {
    const prepared = await prepareOn(
      client,
      "scenario_active",
      scenarioRef(BLOCK),
      { value },
    );
    return apply(client, prepared);
  };

  addRepeat(hub);
  const off = await switched(false);
  assert.ok(off.running_delay?.targets.length > 0);
  scenarioOf(hub, BLOCK).data = plain;
  for (let time = 0; time < 2; time += 1) {
    assert.deepEqual((await read(off)).running_delay, off.running_delay);
  }

  // Still off: the hub refused to turn it back on.
  hub.refuseNext("window.update", { code: -32603, message: "Refused" });
  const turnBack = { change_ref: off.change_ref };
  await client.callTool({ name: "restore_native_change", arguments: turnBack });
  assert.equal(scenarioOf(hub, BLOCK).active, false);
  assert.deepEqual((await read(off)).running_delay, off.running_delay);

  const on = await switched(true);
  const undo = { change_refs: [on.change_ref] };
  const undone = await call(client, "restore_native_change", undo);
  assert.equal(undone.results[0].status, "restored");
  assert.equal(undone.results[0].running_delay, undefined);
  addRepeat(hub);
  assert.equal((await read(on)).running_delay, undefined);
  const again = await call(client, "restore_native_change", undo);
  assert.equal(again.results[0].note, "already_restored");
  assert.equal(again.results[0].running_delay, undefined);

  // Turned off by an earlier version, which kept no delays.
  await editJournal(stateDirectory, off, (stored) => {
    delete stored.scenario_type;
    delete stored.delayed_targets;
  });
  assert.equal((await read(off)).running_delay, undefined);
});

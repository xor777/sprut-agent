import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ORDINARY_HUB_TIMEOUT_MS } from "./support/fake-hub.mjs";
import {
  loadHomeFixture,
  startSimulatedHub,
} from "./support/simulated-hub.mjs";

// The shape of the map, its links and the MeshAction button is the owner's
// hub's (research/protocol/2026-12-29-zigbee-network.md).
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const HOME_REF = "spruthub://hub/sim-apartment-01";
const ZIGBEE = `${HOME_REF}/extension/Controller%3Azigbee`;
const ZIGBEE_WINDOW = "Controller/zigbee/";
const HUB_NODE = "84FD27FFFE000001";
const CHANDELIER = 15;
const TV_PLUG = 20;
const STRIP = 17;
const HALL_LAMP = 12;
const MOTION = 13;
const KETTLE_PLUG = 24;
const KITCHEN_LAMP = 22;
const AIR_CONDITIONER = 19;

const accessoryRef = (id) => `${HOME_REF}/accessory/${id}`;

function meshOption(meshValue) {
  return {
    key: "NetworkMap",
    name: "Карта сети",
    type: "GenericString",
    inputType: "MESH",
    parent: "Map_1",
    read: true,
    write: false,
    visible: true,
    disabled: false,
    value: { meshValue },
  };
}

function meshAction() {
  return {
    key: "MeshAction",
    name: "",
    type: "GenericInteger",
    inputType: "BUTTON",
    parent: "Map_1",
    read: false,
    write: true,
    visible: true,
    disabled: false,
    value: { intValue: 1 },
    validValues: [
      { value: { intValue: 0 }, name: "Опросить сеть" },
      { value: { intValue: 1 }, name: "Обновить карту" },
    ],
  };
}

async function setup(t, { neighbors = [], extraNodes = [] } = {}) {
  const hub = await startSimulatedHub(await loadHomeFixture("apartment"));
  const nodeId = (id) => {
    const accessory = hub.state.accessories.find((entry) => entry.id === id);
    accessory.serial = accessory.deviceId.toUpperCase();
    accessory.deviceId = accessory.serial;
    return accessory.serial;
  };
  const node = (id, type, description, online = true) => ({
    type,
    online,
    root: false,
    id: nodeId(id),
    address: `A${id}`,
    label: "Имя из контроллера",
    description,
    window: `${ZIGBEE_WINDOW}Child/${nodeId(id)}/`,
  });
  const nodes = [
    {
      type: "NODE_COORDINATOR",
      online: true,
      root: true,
      id: HUB_NODE,
      address: "0000",
      label: "Sprut.hub",
    },
    node(TV_PLUG, "NODE_ROUTER", "RSSI -60 / LQI 160"),
    node(CHANDELIER, "NODE_ROUTER", "RSSI -70 / LQI 120"),
    node(STRIP, "NODE_ROUTER", "RSSI -80 / LQI 84"),
    node(HALL_LAMP, "NODE_ROUTER", "RSSI -43 / LQI 228"),
    node(MOTION, "NODE_END_DEVICE", "RSSI -50 / LQI 200"),
    node(KETTLE_PLUG, "NODE_ROUTER", "RSSI -75 / LQI 104"),
    node(KITCHEN_LAMP, "NODE_ROUTER", "RSSI -64 / LQI 144", false),
    ...extraNodes,
  ];
  const route = (from, to) => ({
    type: "LINK_ROUTE",
    directed: true,
    source: nodeId(from),
    target: to === "hub" ? HUB_NODE : nodeId(to),
    label: "route",
  });
  const links = [
    route(TV_PLUG, "hub"),
    route(HALL_LAMP, "hub"),
    route(CHANDELIER, TV_PLUG),
    route(MOTION, TV_PLUG),
    route(STRIP, CHANDELIER),
    route(KITCHEN_LAMP, "hub"),
    ...neighbors.map(([from, to, lqi]) => ({
      type: "LINK_NEIGHBOR",
      source: from === "hub" ? HUB_NODE : nodeId(from),
      target: to === "hub" ? HUB_NODE : nodeId(to),
      weight: lqi / 255,
      label: String(lqi),
    })),
  ];
  const window = {
    windowKey: ZIGBEE_WINDOW,
    label: {
      header: "Настройки",
      text: ZIGBEE_WINDOW,
      status: "Сеть готова",
      progressBar: 40,
    },
    options: [
      meshOption({ nodes, links }),
      meshAction(),
      {
        ...meshAction(),
        key: "DeleteAllAccessories",
        name: "Удалить все аксессуары",
        type: "GenericString",
        value: { stringValue: "" },
        validValues: undefined,
        read: true,
      },
    ],
  };
  hub.state.windows[ZIGBEE_WINDOW] = window;
  hub.state.windows["Controller/ir/"] = {
    windowKey: "Controller/ir/",
    label: { text: "ИК" },
    options: [],
  };

  const stateDirectory = await mkdtemp(
    path.join(tmpdir(), "sprut-agent-network-"),
  );
  const client = new Client({ name: "network-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["src/server.mjs"],
      cwd: projectRoot,
      env: {
        PATH: process.env.PATH,
        ...hub.connectionEnv(),
        SPRUTHUB_TIMEOUT_MS: String(ORDINARY_HUB_TIMEOUT_MS),
        SPRUT_AGENT_STATE_DIR: stateDirectory,
      },
      stderr: "pipe",
    }),
  );
  t.after(async () => {
    await client.close();
    await hub.close();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  return { hub, client, window, nodes, links, nodeId };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  return {
    isError: result.isError === true,
    data: result.structuredContent ?? result.content[0]?.text,
  };
}

async function networkOf(client, ref) {
  const { isError, data } = await call(client, "get_entity", {
    entity_ref: ref,
    include: ["network"],
  });
  assert.equal(isError, false, JSON.stringify(data));
  return data.entity.network;
}

test("a device shows through which devices it reaches the hub, by name and room", async (t) => {
  const { client } = await setup(t);
  const network = await networkOf(client, accessoryRef(STRIP));

  assert.equal(network.connection, "through_others");
  assert.deepEqual(
    network.path.map(({ name, room, ref, lqi }) => [name, room, ref, lqi]),
    [
      ["Люстра", "Гостиная", accessoryRef(CHANDELIER), 120],
      ["Розетка телевизора", "Гостиная", accessoryRef(TV_PLUG), 160],
    ],
    "the way to the hub, next device first",
  );
  assert.equal(network.lqi, 84);
  assert.equal(network.rssi, -80);
  assert.equal(network.carries.total, 0);

  const plug = await networkOf(client, accessoryRef(TV_PLUG));
  assert.equal(plug.connection, "direct");
  assert.deepEqual(plug.path, []);
  assert.equal(plug.carries.total, 3, "those behind the chandelier count too");
  assert.deepEqual(plug.carries.devices.map(({ name }) => name).sort(), [
    "Датчик движения в коридоре",
    "Люстра",
    "Светодиодная лента",
  ]);

  const kettle = await networkOf(client, accessoryRef(KETTLE_PLUG));
  assert.equal(
    kettle.connection,
    "unknown",
    "no route on the map is not a direct connection",
  );
});

// A socket's own values are 13 KB on the owner's hub; the question is about its
// connection.
test("asked only for its network, a device leaves its values out", async (t) => {
  const { client } = await setup(t);
  const read = async (include) =>
    (
      await call(client, "get_entity", {
        entity_ref: accessoryRef(STRIP),
        include,
      })
    ).data.entity;
  const brief = await read(["network"]);
  assert.equal(brief.name, "Светодиодная лента");
  assert.ok("last_report_at" in brief, "whether it is heard at all");
  assert.ok(brief.services.length > 0);
  assert.equal(
    brief.services.some((service) => "characteristics" in service),
    false,
  );
  const whole = await read(["network", "relations"]);
  assert.ok(whole.services[0].characteristics.length > 0);
  assert.ok(whole.network && whole.relations);
});

test("the controller sums its network up: who carries the others, who is off, who is weak", async (t) => {
  const { client } = await setup(t);
  const network = await networkOf(client, ZIGBEE);

  assert.deepEqual(network.devices, {
    total: 7,
    offline: 1,
    direct: 3,
    through_others: 3,
    route_unknown: 1,
  });
  assert.deepEqual(
    network.relays.map(({ name, carries }) => [name, carries]),
    [
      ["Розетка телевизора", 3],
      ["Люстра", 1],
    ],
  );
  assert.deepEqual(
    network.offline.map(({ name, room }) => [name, room]),
    [["Свет на кухне", "Кухня"]],
  );
  assert.deepEqual(
    network.weakest
      .slice(0, 2)
      .map(({ name, lqi, through }) => [name, lqi, through]),
    [
      ["Светодиодная лента", 84, "Люстра"],
      ["Розетка чайника", 104, null],
    ],
  );
  assert.deepEqual(
    network.route_unknown.map(({ name }) => name),
    ["Розетка чайника"],
  );
  assert.equal(network.neighbors_polled, 0);
});

test("the whole network of a large home stays a short answer", async (t) => {
  const extraNodes = Array.from({ length: 150 }, (_, index) => ({
    type: "NODE_ROUTER",
    online: index % 2 === 0,
    root: false,
    id: `FF${String(index).padStart(14, "0")}`,
    address: `F${index}`,
    label: `Лампа без карточки ${index}`,
    description: "RSSI -90 / LQI 40",
  }));
  const { client } = await setup(t, { extraNodes });
  const network = await networkOf(client, ZIGBEE);
  assert.equal(network.devices.total, 157);
  assert.equal(network.devices.offline, 76);
  assert.ok(network.offline.length < 76);
  assert.ok(
    Buffer.byteLength(JSON.stringify(network)) < 5_000,
    `${Buffer.byteLength(JSON.stringify(network))} bytes`,
  );
});

test("after a poll a device shows which neighbours could carry it", async (t) => {
  const { client } = await setup(t, {
    // An address left in somebody's table: not a device of this controller.
    extraNodes: [{ id: "A4C1381ABA000001" }],
    neighbors: [
      [STRIP, CHANDELIER, 90],
      [HALL_LAMP, STRIP, 230],
      ["hub", STRIP, 60],
      [STRIP, KITCHEN_LAMP, 250],
      [HALL_LAMP, TV_PLUG, 100],
    ],
  });
  const network = await networkOf(client, accessoryRef(STRIP));
  assert.deepEqual(
    network.neighbors.map(({ name, lqi, online }) => [name, lqi, online]),
    [
      ["Свет на кухне", 250, false],
      ["Свет в прихожей", 230, true],
      ["Люстра", 90, true],
      ["SprutHub", 60, true],
    ],
  );
  const overview = await networkOf(client, ZIGBEE);
  assert.equal(overview.neighbors_polled, 3, "the hub, the strip, the lamp");
  assert.equal(overview.devices.total, 7);
});

test("a map that goes round in a circle still gives an answer", async (t) => {
  const { client, window, nodeId } = await setup(t);
  const { links } = window.options[0].value.meshValue;
  links.find(({ source }) => source === nodeId(TV_PLUG)).target =
    nodeId(CHANDELIER);
  const network = await networkOf(client, accessoryRef(STRIP));
  assert.equal(network.connection, "unknown");
  assert.deepEqual(
    network.path.map(({ name }) => name),
    ["Люстра", "Розетка телевизора"],
  );
});

test("a device of a controller without a map says so", async (t) => {
  const { client } = await setup(t);
  const network = await networkOf(client, accessoryRef(AIR_CONDITIONER));
  assert.equal(network.available, false);
  assert.match(network.reason, /no network map/);
});

test("the controller's settings point to the network instead of an empty map", async (t) => {
  const { client } = await setup(t);
  const { data } = await call(client, "get_entity", {
    entity_ref: `${HOME_REF}/window/${encodeURIComponent(ZIGBEE_WINDOW)}`,
  });
  const map = data.entity.options.find(({ key }) => key === "NetworkMap");
  assert.deepEqual(map.next, {
    tool: "get_entity",
    arguments: { entity_ref: ZIGBEE, include: ["network"] },
  });
  assert.equal("configured_value" in map, false);
});

test("the agent polls the network by the hub's own button and nothing else there", async (t) => {
  const { client, hub, window } = await setup(t);
  const { poll } = await networkOf(client, ZIGBEE);
  assert.equal(poll.change.arguments.option_key, "MeshAction");
  const prepared = await call(client, poll.change.tool, {
    ...poll.change.arguments,
    reason: "посмотреть, кто кого слышит",
  });
  assert.equal(prepared.isError, false, JSON.stringify(prepared.data));
  assert.equal(prepared.data.button.name, "Опросить сеть");
  assert.doesNotMatch(prepared.data.limitations.join(" "), /Telegram/);
  window.label.status = "Опрос узла: Люстра";
  window.label.progressBar = 5;
  const applied = await call(client, "apply_native_change", {
    change_ref: prepared.data.change_ref,
  });
  assert.equal(applied.data.status, "applied");
  assert.equal(applied.data.observed_effect.hub_status, "Опрос узла: Люстра");
  const written = hub.requests
    .filter(({ params }) => params.window?.update)
    .map(({ params }) => params.window.update);
  assert.deepEqual(written, [
    {
      windowKey: ZIGBEE_WINDOW,
      options: [{ key: "MeshAction", value: { intValue: 0 } }],
    },
  ]);

  const removal = await call(client, "prepare_native_change", {
    operation: "window_button",
    target_ref: `${HOME_REF}/window/${encodeURIComponent(ZIGBEE_WINDOW)}`,
    option_key: "DeleteAllAccessories",
    reason: "x",
  });
  assert.equal(removal.isError, true);
  assert.equal(removal.data.error.code, "unsupported_window_button");
});

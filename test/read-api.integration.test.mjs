import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { createSprutHubReader } from "../dist/plugin/dist/read.mjs";
import { createSprutHubReader as createSourceSprutHubReader } from "../src/read-api.mjs";
import { SprutHubError } from "../src/spruthub-client.mjs";
import { FAKE_HUB_HOST, ORDINARY_HUB_TIMEOUT_MS } from "./support/fake-hub.mjs";
import {
  loadHomeFixture,
  startSimulatedHub,
} from "./support/simulated-hub.mjs";

const homeRef = "spruthub://hub/home-1";
const temperatureRef = `${homeRef}/accessory/10/service/20/characteristic/30`;
const lightRef = `${homeRef}/accessory/11/service/21/characteristic/31`;
const failedRef = `${homeRef}/accessory/12/service/22/characteristic/32`;

test("an external Node consumer reads fresh selected values and closes the installed reader", async (t) => {
  const hub = await startReadHub(t);
  const reader = createSprutHubReader({
    env: {
      SPRUTHUB_TOKEN: "local-only-token",
      SPRUTHUB_URL: hub.url,
      SPRUTHUB_SERIAL: "home-1",
      SPRUTHUB_CID: "external-reader-test",
      SPRUTHUB_TIMEOUT_MS: String(ORDINARY_HUB_TIMEOUT_MS),
    },
  });
  const selection = {
    homeRef,
    readings: [
      { ref: temperatureRef, label: "Температура" },
      { ref: lightRef, label: "Лампа" },
      { ref: failedRef, label: "Недоступный датчик" },
    ],
  };

  const first = await reader.read(selection);
  assert.equal(first.status, "degraded");
  assert.deepEqual(
    first.readings.map(({ label, status, type, value, unit }) => ({
      label,
      status,
      type,
      value,
      unit,
    })),
    [
      {
        label: "Температура",
        status: "ok",
        type: "CurrentTemperature",
        value: 0,
        unit: "celsius",
      },
      {
        label: "Лампа",
        status: "ok",
        type: "On",
        value: false,
        unit: null,
      },
      {
        label: "Недоступный датчик",
        status: "error",
        type: undefined,
        value: undefined,
        unit: undefined,
      },
    ],
  );
  assert.deepEqual(first.readings[0].enum, {
    key: "freezing",
    name: "Ноль",
  });
  assert.equal(first.readings[2].error.code, "request_rejected");
  assert.equal(first.readings[2].error.retryable, false);
  assert.equal(JSON.stringify(first).includes("local-only-token"), false);

  hub.temperature = 21.5;
  const second = await reader.read(selection);
  assert.equal(second.readings[0].value, 21.5);
  assert.equal(second.readings[1].value, false);
  assert.equal(second.readings[2].error.code, "request_rejected");
  assert.deepEqual(
    hub.requests
      .filter(({ params }) => params.accessory?.get)
      .map(({ params }) => params.accessory.get.id),
    [10, 11, 12, 10, 11, 12],
  );

  const serverConnectionClosed = hub.waitForConnectionClose();
  await Promise.all([reader.close(), serverConnectionClosed]);
  assert.equal(hub.connections(), 0);
});

test("the public reader rejects a mixed-home selection before contacting SprutHub", async () => {
  let connectionRequested = false;
  const reader = createSprutHubReader({
    connection: {
      secrets: [],
      async getClient() {
        connectionRequested = true;
        throw new Error("must not connect");
      },
    },
  });

  await assert.rejects(
    reader.read({
      homeRef,
      readings: [
        {
          ref: "spruthub://hub/other/accessory/1/service/2/characteristic/3",
          label: "Чужой дом",
        },
      ],
    }),
    (error) =>
      error.code === "invalid_selection" &&
      error.action === "fix_read_selection",
  );
  assert.equal(connectionRequested, false);
});

test("the public reader preserves a useful source error without exposing connection secrets", async () => {
  const secret = "local-only-password";
  let closed = false;
  const reader = createSourceSprutHubReader({
    connection: {
      secrets: [secret],
      async getClient() {
        return {
          async getEntity() {
            throw new SprutHubError(
              "connection_closed",
              `Connection failed without exposing ${secret}`,
              "retry",
            );
          },
          async close() {
            closed = true;
          },
        };
      },
    },
  });

  const result = await reader.read({
    homeRef,
    readings: [{ ref: temperatureRef, label: "Температура" }],
  });

  assert.equal(result.status, "error");
  assert.equal(result.readings[0].error.code, "connection_closed");
  assert.equal(result.readings[0].error.retryable, true);
  assert.equal(result.readings[0].error.action, "retry");
  assert.equal(JSON.stringify(result).includes(secret), false);
  await reader.close();
  assert.equal(closed, true);
});

// A watcher of the simulated home: what it was told, in order.
function watchHome(t, env, options) {
  const reader = createSourceSprutHubReader({ env });
  const texts = [];
  const changes = [];
  reader.watch({
    onNotification: ({ text }) => texts.push(text),
    onConnection: (isUp, error) =>
      changes.push({ isUp, code: error?.code, at: Date.now() }),
    ...options,
  });
  t.after(() => reader.close());
  return {
    reader,
    texts,
    changes,
    until: async (isDone, what) => {
      const deadline = Date.now() + ORDINARY_HUB_TIMEOUT_MS;
      while (!isDone()) {
        assert.ok(Date.now() < deadline, `waited in vain: ${what}`);
        await sleep(10);
      }
    },
  };
}

test("a watcher hears the home's notifications, also after its connection was cut, until it is closed", async (t) => {
  const hub = await startSimulatedHub(await loadHomeFixture("apartment"));
  t.after(() => hub.close());
  const { reader, texts, changes, until } = watchHome(t, hub.connectionEnv());
  await until(() => changes.length === 1, "the home is reached");
  assert.equal(changes[0].isUp, true);
  hub.notify("В ванной протечка");
  await until(() => texts.length === 1, "the notification");
  // Other events of the home are not notifications.
  hub.restEvent();

  await hub.dropConnections();
  await until(() => changes.length === 3, "the connection is back");
  assert.deepEqual(
    changes.map(({ isUp }) => isUp),
    [true, false, true],
  );
  assert.equal(changes[1].code, "connection_closed");
  hub.notify("Дверь открыта");
  await until(() => texts.length === 2, "a notification after the cut");
  assert.deepEqual(texts, ["В ванной протечка", "Дверь открыта"]);

  await reader.close();
  await until(
    () => hub.connections().every(({ closed_at }) => closed_at !== null),
    "no connection is left",
  );
  await sleep(1_500);
  assert.equal(hub.connections().length, 2, "and none is opened again");
});

test("a watcher notices a connection that died without closing", async (t) => {
  const hub = await startSimulatedHub(await loadHomeFixture("apartment"));
  t.after(() => hub.close());
  const { texts, changes, until } = watchHome(
    t,
    { ...hub.connectionEnv(), SPRUTHUB_TIMEOUT_MS: "400" },
    { checkEveryMs: 100 },
  );
  await until(() => changes.length > 0, "the home is reached");
  hub.loseNext("room.list");
  await until(() => changes.some(({ isUp }) => !isUp), "the silence is seen");
  assert.equal(changes.find(({ isUp }) => !isUp).code, "timeout");
  await until(() => changes.at(-1).isUp, "the connection is back");
  hub.notify("Дверь открыта");
  await until(() => texts.length > 0, "the notification");
  assert.deepEqual(texts, ["Дверь открыта"]);
});

test("a watcher renews an expired session at once, and one refused right after a login costs no more logins", async (t) => {
  const hub = await startSimulatedHub(await loadHomeFixture("apartment"), {
    account: { login: "owner@example.test", password: "watch-test-password" },
  });
  t.after(() => hub.close());
  const directory = await mkdtemp(path.join(tmpdir(), "sprut-watch-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { changes, until } = watchHome(
    t,
    {
      SPRUTHUB_URL: hub.url,
      SPRUTHUB_LOGIN: "owner@example.test",
      SPRUTHUB_PASSWORD: "watch-test-password",
      SPRUT_AGENT_SESSION_FILE: path.join(directory, "session.json"),
      SPRUTHUB_TIMEOUT_MS: "300",
    },
    { checkEveryMs: 100 },
  );
  const logins = () =>
    hub.requests.filter(({ method }) => method === "account.auth").length;
  await until(() => changes.length > 0, "the home is reached");
  hub.expireTokens();
  await until(() => logins() === 2 && changes.length > 5, "a new session");
  assert.ok(changes.every(({ isUp }) => isUp));

  // The hub gives a session and then does not take it for the home.
  for (let left = 50; left > 0; left -= 1) {
    hub.refuseNext("room.list", { code: -666003, message: "Incorrect token" });
  }
  await until(() => changes.some(({ isUp }) => !isUp), "the refusal");
  const before = logins();
  await sleep(4_000);
  assert.equal(logins(), before, "each login brings the hub's block nearer");
  assert.equal(changes.filter(({ isUp }) => !isUp).length, 1);
});

test("a watcher asks an absent home ever more rarely and finds it when it is back", async (t) => {
  const fixture = await loadHomeFixture("apartment");
  const gone = await startSimulatedHub(fixture);
  const env = gone.connectionEnv();
  await gone.close();
  const { changes, until } = watchHome(t, env);
  await until(() => changes.length === 3, "three attempts");
  assert.ok(changes.every(({ code }) => code === "connection_failed"));
  const [first, second, third] = changes.map(({ at }) => at);
  assert.ok(second - first >= 900, "it does not hammer the hub");
  assert.ok(third - second >= 1_800, "each pause is longer");
  const back = await startSimulatedHub(fixture, {
    port: Number(new URL(env.SPRUTHUB_URL).port),
  });
  t.after(() => back.close());
  await until(() => changes.at(-1).isUp, "the home is back");
});

async function startReadHub(t) {
  const requests = [];
  const state = { temperature: 0 };
  const server = new WebSocketServer({ host: FAKE_HUB_HOST, port: 0 });
  await once(server, "listening");
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      requests.push(request);
      assert.equal(request.token, "local-only-token");
      if (request.params.hub?.list) {
        reply(socket, request.id, {
          hub: {
            list: {
              hubs: [
                {
                  serial: "home-1",
                  name: "Дом",
                  online: true,
                  owner: true,
                  model: "Sprut.hub 2",
                  version: { current: { version: "3.0.0", revision: "1" } },
                },
              ],
            },
          },
        });
        return;
      }
      assert.equal(request.serial, "home-1");
      const accessoryId = request.params.accessory?.get?.id;
      if (accessoryId === 12) {
        socket.send(
          JSON.stringify({
            id: request.id,
            error: { code: 503, message: "selected source unavailable" },
          }),
        );
        return;
      }
      if (accessoryId === 10) {
        reply(
          socket,
          request.id,
          accessoryResult(10, 20, 30, {
            name: "Температура",
            type: "CurrentTemperature",
            read: true,
            write: false,
            events: true,
            unit: "celsius",
            value: { doubleValue: state.temperature },
            validValues: [
              {
                key: "freezing",
                name: "Ноль",
                value: { doubleValue: 0 },
                checked: false,
              },
              {
                key: "above-freezing",
                name: "Выше нуля",
                value: { doubleValue: 1 },
                checked: true,
              },
            ],
          }),
        );
        return;
      }
      if (accessoryId === 11) {
        reply(
          socket,
          request.id,
          accessoryResult(11, 21, 31, {
            name: "Лампа",
            type: "On",
            read: true,
            write: false,
            events: true,
            value: { boolValue: false },
          }),
        );
        return;
      }
      assert.fail(
        `unsupported SprutHub request: ${JSON.stringify(request.params)}`,
      );
    });
  });
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    requests,
    get temperature() {
      return state.temperature;
    },
    set temperature(value) {
      state.temperature = value;
    },
    url: `ws://127.0.0.1:${address.port}`,
    connections: () => server.clients.size,
    waitForConnectionClose() {
      assert.equal(
        server.clients.size,
        1,
        "expected one reader connection before close",
      );
      const [socket] = server.clients;
      return waitForSocketClose(socket);
    },
  };
}

function waitForSocketClose(socket, timeoutMs = 1_000) {
  return new Promise((resolve, reject) => {
    const onClose = () => {
      clearTimeout(timeout);
      resolve();
    };
    const timeout = setTimeout(() => {
      socket.off("close", onClose);
      reject(
        new Error(
          `reader connection did not close on the SprutHub side within ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    socket.once("close", onClose);
  });
}

function accessoryResult(accessoryId, serviceId, characteristicId, control) {
  return {
    accessory: {
      get: {
        id: accessoryId,
        roomId: 1,
        name: `Accessory ${accessoryId}`,
        online: true,
        services: [
          {
            aId: accessoryId,
            sId: serviceId,
            name: `Service ${serviceId}`,
            type: "Sensor",
            characteristics: [
              {
                aId: accessoryId,
                sId: serviceId,
                cId: characteristicId,
                control,
              },
            ],
          },
        ],
      },
    },
  };
}

function reply(socket, id, result) {
  socket.send(JSON.stringify({ id, result }));
}

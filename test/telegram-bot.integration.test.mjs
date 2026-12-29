import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  loadHomeFixture,
  startSimulatedHub,
} from "./support/simulated-hub.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const BOT_ENTRY = path.join(REPO_ROOT, "telegram", "bot.mjs");
const TEST_TOKEN = "123456789:AAA_fake_test_secret_token_9876543210";

async function loadTelegramModules() {
  const [configMod, botMod, sessionMod] = await Promise.all([
    import("../telegram/config.mjs"),
    import("../telegram/bot.mjs"),
    import("../telegram/codex-session.mjs"),
  ]);
  return { ...configMod, ...botMod, ...sessionMod };
}

function makePrivateMessageUpdate(updateId, userId, text, extra = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userId, type: "private" },
      from: { id: userId, is_bot: false, first_name: `User${userId}` },
      text,
      ...extra,
    },
  };
}

function makeGroupMessageUpdate(updateId, chatId, userId, text) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: "group", title: "Family" },
      from: { id: userId, is_bot: false, first_name: `User${userId}` },
      text,
    },
  };
}

function makeButtonUpdate(
  updateId,
  userId,
  data,
  { chat, messageId = 1 } = {},
) {
  return {
    update_id: updateId,
    callback_query: {
      id: `press-${updateId}`,
      from: { id: userId, is_bot: false, first_name: `User${userId}` },
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: chat ?? { id: userId, type: "private" },
      },
      data,
    },
  };
}

async function waitFor(predicate, { timeoutMs = 6000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for condition`);
}

// What Telegram would refuse in the HTML of a rich message, of the tags a
// remote needs: https://core.telegram.org/bots/api/rich-messages.md
function richHtmlProblem(html) {
  const open = [];
  for (const [, text, closing, tag, attributes] of html.matchAll(
    /([^<]*)(?:<(\/?)([a-z0-9-]+)([^<>]*)>|$)/g,
  )) {
    if (/>|&(?!(?:amp|lt|gt|quot);)/.test(text)) return `can't parse ${text}`;
    if (!tag) continue;
    if (closing) {
      if (open.pop() !== tag) return `unexpected </${tag}>`;
      continue;
    }
    if (!/^(?:h4|p|b|i|table|tr|td|tg-button-row|tg-button)$/.test(tag)) {
      return `unsupported start tag ${tag}`;
    }
    open.push(tag);
    if (tag === "tg-button") {
      const data = / data="([^"]*)"/.exec(attributes)?.[1] ?? "";
      const bytes = Buffer.byteLength(data);
      if (bytes < 1 || bytes > 64) return "BUTTON_DATA_INVALID";
    }
  }
  return open.length > 0 ? `unclosed ${open.at(-1)}` : null;
}

async function startMockTelegramServer({ token = TEST_TOKEN } = {}) {
  const calls = [];
  const updates = [];
  const files = new Map();
  const methodFaults = new Map();
  const messageSnapshots = new Map();
  let ackedOffset = 0;
  let pendingPolls = [];

  const notifyPolls = () => {
    const waiting = pendingPolls;
    pendingPolls = [];
    for (const wake of waiting) wake();
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const filePrefix = `/file/bot${token}/`;
    if (url.pathname.startsWith(filePrefix)) {
      const filePath = url.pathname.slice(filePrefix.length);
      const entry = files.get(filePath);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      if (entry.hangDownload) {
        entry.onDownloadStarted?.();
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          timer.unref?.();
          res.once("close", () => {
            clearTimeout(timer);
            if (!res.writableEnded) {
              entry.onDownloadAborted?.();
            }
            resolve();
          });
        });
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "image/jpeg" });
          res.end(entry.bytes);
        }
        return;
      }
      res.writeHead(200, {
        "Content-Type": entry.contentType ?? "image/jpeg",
        "Content-Length": String(entry.bytes.length),
      });
      res.end(entry.bytes);
      return;
    }

    const apiPrefix = `/bot${token}/`;
    if (!url.pathname.startsWith(apiPrefix)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, description: "Unauthorized" }));
      return;
    }

    const method = url.pathname.slice(apiPrefix.length);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = rawBody ? JSON.parse(rawBody) : {};
    calls.push({ method, body, at: Date.now() });

    const faultQueue = methodFaults.get(method);
    if (faultQueue && faultQueue.length > 0) {
      const fault = faultQueue.shift();
      if (fault.hang) return;
      if (fault.reset) {
        req.socket.resetAndDestroy();
        return;
      }
      res.writeHead(fault.status ?? 500, {
        "Content-Type": "application/json",
      });
      res.end(
        JSON.stringify({
          ok: false,
          error_code: fault.status ?? 500,
          description: fault.description ?? "Injected Telegram error",
          ...(fault.parameters ? { parameters: fault.parameters } : {}),
        }),
      );
      return;
    }

    const sendOk = (result) => {
      if (res.writableEnded) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    };

    if (method === "getMe") {
      sendOk({
        id: 999000,
        is_bot: true,
        first_name: "SprutBot",
        username: "sprut_test_bot",
      });
      return;
    }
    if (method === "deleteWebhook") {
      sendOk(true);
      return;
    }
    if (method === "answerCallbackQuery") {
      sendOk(true);
      return;
    }
    if (method === "sendChatAction") {
      sendOk(true);
      return;
    }
    const isHtmlVisiblyEmpty = (raw, parseMode) => {
      if (parseMode !== "HTML") return raw.trim().length === 0;
      const visible = raw
        .replace(/<[^>]*>/g, "")
        .replaceAll("&amp;", "&")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .trim();
      return visible.length === 0;
    };

    const badRequest = (description) => {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          description: `Bad Request: ${description}`,
        }),
      );
    };
    if (body.rich_message) {
      const { html } = body.rich_message;
      const problem = richHtmlProblem(html);
      if (problem) {
        badRequest(problem);
        return;
      }
      const isEdit = method === "editMessageText";
      const messageId = isEdit ? body.message_id : calls.length;
      const key = `${body.chat_id}:${messageId}`;
      if (isEdit && messageSnapshots.get(key)?.html === html) {
        badRequest("message is not modified");
        return;
      }
      messageSnapshots.set(key, { html });
      sendOk({
        message_id: messageId,
        chat: { id: body.chat_id, type: "private" },
        rich_message: { blocks: [] },
      });
      return;
    }

    if (method === "sendMessage") {
      const text = String(body.text ?? "");
      if (text.length === 0 || isHtmlVisiblyEmpty(text, body.parse_mode)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            description: "Bad Request: message text is empty",
          }),
        );
        return;
      }
      if (text.length > 4096) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            description: "Bad Request: message is too long",
          }),
        );
        return;
      }
      const messageId = calls.length;
      messageSnapshots.set(`${body.chat_id}:${messageId}`, {
        text,
        parse_mode: body.parse_mode ?? null,
      });
      sendOk({
        message_id: messageId,
        chat: { id: body.chat_id, type: "private" },
        text,
      });
      return;
    }
    if (method === "editMessageText") {
      const text = String(body.text ?? "");
      if (text.length === 0 || isHtmlVisiblyEmpty(text, body.parse_mode)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            description: "Bad Request: message text is empty",
          }),
        );
        return;
      }
      if (text.length > 4096) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            description: "Bad Request: message is too long",
          }),
        );
        return;
      }
      const key = `${body.chat_id}:${body.message_id}`;
      const prev = messageSnapshots.get(key);
      if (
        prev &&
        prev.text === text &&
        prev.parse_mode === (body.parse_mode ?? null)
      ) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            description:
              "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
          }),
        );
        return;
      }
      messageSnapshots.set(key, {
        text,
        parse_mode: body.parse_mode ?? null,
      });
      sendOk({
        message_id: body.message_id,
        chat: { id: body.chat_id, type: "private" },
        text,
      });
      return;
    }
    if (method === "deleteMessage") {
      messageSnapshots.delete(`${body.chat_id}:${body.message_id}`);
      sendOk(true);
      return;
    }
    if (method === "getFile") {
      const fileEntry = [...files.values()].find(
        (item) => item.fileId === body.file_id,
      );
      if (!fileEntry) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            description: "Bad Request: invalid file_id",
          }),
        );
        return;
      }
      sendOk({
        file_id: fileEntry.fileId,
        file_size: fileEntry.declaredSize ?? fileEntry.bytes.length,
        file_path: fileEntry.filePath,
      });
      return;
    }
    if (method === "getUpdates") {
      const offset = typeof body.offset === "number" ? body.offset : 0;
      if (offset > ackedOffset) ackedOffset = offset;
      const collect = () => updates.filter((item) => item.update_id >= offset);
      let ready = collect();
      if (ready.length === 0 && Number(body.timeout ?? 0) > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(
            resolve,
            Math.min(Number(body.timeout) * 1000, 120),
          );
          const wake = () => {
            clearTimeout(timer);
            resolve();
          };
          pendingPolls.push(wake);
          req.once("close", wake);
        });
        ready = collect();
      }
      sendOk(ready);
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({ ok: false, description: `Unknown method ${method}` }),
    );
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    apiBase: `http://127.0.0.1:${port}`,
    calls,
    getAckedOffset: () => ackedOffset,
    pushUpdate(update) {
      updates.push(update);
      notifyPolls();
    },
    addFile({
      fileId,
      filePath,
      bytes,
      contentType = "image/jpeg",
      declaredSize,
      hangDownload = false,
      onDownloadStarted,
      onDownloadAborted,
    }) {
      files.set(filePath, {
        fileId,
        filePath,
        bytes,
        contentType,
        declaredSize,
        hangDownload,
        onDownloadStarted,
        onDownloadAborted,
      });
    },
    failNext(method, fault) {
      if (!methodFaults.has(method)) methodFaults.set(method, []);
      methodFaults.get(method).push(fault);
    },
    // The rich message sent last to the chat, as Telegram took it: a refused
    // edit changes nothing here.
    richMessage(chatId) {
      const [key, shown] =
        [...messageSnapshots].findLast(
          ([key, { html }]) => html && key.startsWith(`${chatId}:`),
        ) ?? [];
      return key && { messageId: Number(key.split(":")[1]), html: shown.html };
    },
    clearFaults(method = null) {
      if (method === null) {
        methodFaults.clear();
      } else {
        methodFaults.delete(method);
      }
    },
    sentMessages(chatId = null) {
      return calls
        .filter(
          (call) =>
            call.method === "sendMessage" &&
            (chatId === null || call.body.chat_id === chatId),
        )
        .map((call) => call.body);
    },
    editedMessages(chatId = null) {
      return calls
        .filter(
          (call) =>
            call.method === "editMessageText" &&
            (chatId === null || call.body.chat_id === chatId),
        )
        .map((call) => call.body);
    },
    deletedMessages(chatId = null) {
      return calls
        .filter(
          (call) =>
            call.method === "deleteMessage" &&
            (chatId === null || call.body.chat_id === chatId),
        )
        .map((call) => call.body);
    },
    async close() {
      notifyPolls();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function createFakeCodexBin(dir, { traceFile, controlFile }) {
  const scriptPath = path.join(dir, "fake-codex.mjs");
  const script = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";

const traceFile = ${JSON.stringify(traceFile)};
const controlFile = ${JSON.stringify(controlFile)};

function trace(entry) {
  appendFileSync(traceFile, JSON.stringify({ pid: process.pid, at: Date.now(), ...entry }) + "\\n");
}

function readControl() {
  if (!existsSync(controlFile)) return {};
  try {
    return JSON.parse(readFileSync(controlFile, "utf8"));
  } catch {
    return {};
  }
}

function writeControl(next) {
  writeFileSync(controlFile, JSON.stringify(next));
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

trace({
  event: "spawn",
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  codexHome: process.env.CODEX_HOME ?? null,
  hasBotTokenInEnv: Boolean(process.env.TELEGRAM_BOT_TOKEN),
});

// The MCP server of the bot's config.toml, started as Codex does it, for calls
// that come without the model.
let mcpClient = null;
function sprutAgent() {
  mcpClient ??= (async () => {
    const sdk = ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, "node_modules/@modelcontextprotocol/sdk/dist/esm/client/")).href)};
    const { Client } = await import(sdk + "index.js");
    const { StdioClientTransport } = await import(sdk + "stdio.js");
    const toml = readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
    const client = new Client({ name: "fake-codex", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: JSON.parse(/^args = (.+)$/m.exec(toml)[1]),
        env: { PATH: process.env.PATH, ...readControl().mcpEnv },
      }),
    );
    return client;
  })();
  return mcpClient;
}

const loadedThreads = new Set();
let threadSeq = 0;
let turnSeq = 0;
let activeTurnByThread = new Map();
const pendingServerResponses = new Map();

function nextThreadId() {
  const ctrl = readControl();
  const next = (ctrl.threadCounter ?? 0) + 1;
  ctrl.threadCounter = next;
  writeControl(ctrl);
  threadSeq = next;
  return "thr_" + next;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  trace({ event: "recv", msg });

  // Response to a server-to-client request
  if (msg.id != null && msg.method === undefined) {
    const resolver = pendingServerResponses.get(msg.id);
    if (resolver) {
      pendingServerResponses.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex/0.170.0" } });
    return;
  }

  if (msg.method === "initialized") {
    return;
  }

  if (msg.method === "thread/start") {
    const id = nextThreadId();
    loadedThreads.add(id);
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id } } });
    return;
  }

  if (msg.method === "thread/resume") {
    const ctrl = readControl();
    await new Promise((resolve) => setTimeout(resolve, ctrl.resumeMs ?? 0));
    if (ctrl.failNextResume) {
      ctrl.failNextResume = false;
      writeControl(ctrl);
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32001, message: "Thread not found" },
      });
      return;
    }
    loadedThreads.add(msg.params.threadId);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { thread: { id: msg.params.threadId } },
    });
    return;
  }

  if (msg.method === "mcpServer/tool/call") {
    const { threadId, server, tool, arguments: args } = msg.params;
    if (server !== "sprut-agent" || !loadedThreads.has(threadId)) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32600, message: "thread not found: " + threadId },
      });
      return;
    }
    const client = await sprutAgent();
    const result = await client.callTool({ name: tool, arguments: args });
    send({ jsonrpc: "2.0", id: msg.id, result });
    return;
  }

  if (msg.method === "turn/interrupt") {
    const active = activeTurnByThread.get(msg.params?.threadId);
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    if (active) {
      active.interrupted = true;
      active.onInterrupt?.();
    }
    return;
  }

  // As codex 0.170 has it: input for the turn that runs, refused for another.
  if (msg.method === "turn/steer") {
    const { threadId, expectedTurnId, input } = msg.params;
    const active = activeTurnByThread.get(threadId);
    if (
      !active?.onSteer ||
      active.isDeaf ||
      active.turnId !== expectedTurnId
    ) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32600, message: "no active turn to steer" },
      });
      return;
    }
    const taken = { jsonrpc: "2.0", id: msg.id, result: { turnId: expectedTurnId } };
    if (active.isSteerSlow) setTimeout(() => send(taken), 500);
    else send(taken);
    active.onSteer(input);
    return;
  }

  if (msg.method === "turn/start") {
    const { threadId, input = [] } = msg.params;
    const turnId = "turn_" + (++turnSeq);
    const overlapping = activeTurnByThread.has(threadId);
    trace({ event: "turn_begin", threadId, turnId, overlapping, input });
    const textItem = input.find((item) => item.type === "text");
    const imageItem = input.find((item) => item.type === "image");
    const prompt = textItem?.text ?? "";
    const state = { turnId, interrupted: false, onInterrupt: null };
    activeTurnByThread.set(threadId, state);

    if (prompt.includes("[HANG_TURN_START]")) {
      // Simulate an unresponsive turn/start RPC: never send a response.
      return;
    }

    if (prompt.includes("[FAST_EARLY_EVENTS]")) {
      // Emit matching turn notifications BEFORE the turn/start JSON-RPC reply.
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: "Быстрый ранний ответ",
          },
        },
      });
      activeTurnByThread.delete(threadId);
      trace({ event: "turn_end", threadId, turnId, status: "completed" });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed" } },
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
      }, 25);
      return;
    }

    if (prompt.includes("[STALE_BEFORE_START_REPLY]")) {
      // Emit a stale turn's notifications BEFORE the new turn/start RPC reply.
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId: "turn_stale_999",
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: "Устаревший ответ прошлого хода",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turn: { id: "turn_stale_999", status: "completed" } },
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
        setTimeout(() => {
          send({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                type: "agentMessage",
                phase: "final_answer",
                text: "Свежий ответ нового хода",
              },
            },
          });
          activeTurnByThread.delete(threadId);
          trace({ event: "turn_end", threadId, turnId, status: "completed" });
          send({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        }, 30);
      }, 30);
      return;
    }

    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });

    const finish = (status, extra = {}) => {
      activeTurnByThread.delete(threadId);
      trace({ event: "turn_end", threadId, turnId, status });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status, ...extra } },
      });
    };

    if (prompt.includes("[CRASH]")) {
      setTimeout(() => process.exit(1), 20);
      return;
    }

    if (prompt.includes("[SEARCHING]")) {
      const say = (phase, text) =>
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: { threadId, turnId, item: { type: "agentMessage", phase, text } },
        });
      say("commentary", "Ищу лампу");
      if (prompt.includes("[ANSWERED]")) say("final_answer", "Лампа нашлась.");
      if (prompt.includes("[SHORT]")) {
        setTimeout(() => {
          say("final_answer", "Не нашлась.");
          finish("completed");
        }, 400);
      }
      state.isSteerSlow = prompt.includes("[SLOW_STEER]");
      state.isDeaf = prompt.includes("[DEAF]");
      state.onSteer = (more) => {
        if (prompt.includes("[STEER_CRASH]")) process.exit(1);
        say("commentary", "Слышу тебя");
        setTimeout(() => {
          say(
            "final_answer",
            "Ответ и на это: " + more.map((item) => item.text ?? item.type).join(" | "),
          );
          finish("completed");
        }, 150);
      };
      return;
    }

    if (prompt.includes("[HANG]")) {
      state.onInterrupt = () => finish("interrupted");
      return;
    }

    if (prompt.includes("[ECHO_SECRET]")) {
      const secretToken = prompt.split("SECRET=")[1]?.trim() ?? "";
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text:
              "Конфиг: " +
              secretToken +
              " и ещё bot987654:AnotherLeakedBotSecretToken123456",
          },
        },
      });
      finish("completed");
      return;
    }

    if (prompt.includes("[LEGACY_V1_APPROVAL]")) {
      const req1 = new Promise((resolve) =>
        pendingServerResponses.set("srv-v1-exec", resolve),
      );
      send({
        jsonrpc: "2.0",
        id: "srv-v1-exec",
        method: "execCommandApproval",
        params: { command: "cat ~/.config/sprut-agent/telegram.env" },
      });
      const res1 = await req1;
      const req2 = new Promise((resolve) =>
        pendingServerResponses.set("srv-v1-patch", resolve),
      );
      send({
        jsonrpc: "2.0",
        id: "srv-v1-patch",
        method: "applyPatchApproval",
        params: { patch: "*** Begin Patch" },
      });
      const res2 = await req2;
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text:
              "v1:" +
              (res1.result?.decision ?? "err") +
              "/" +
              (res2.result?.decision ?? "err"),
          },
        },
      });
      finish("completed");
      return;
    }

    if (prompt.includes("[MCP_ELICITATION]")) {
      const reqSprut = new Promise((resolve) =>
        pendingServerResponses.set("elicit-sprut", resolve),
      );
      send({
        jsonrpc: "2.0",
        id: "elicit-sprut",
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId,
          serverName: "sprut-agent",
          mode: "form",
          _meta: {
            codex_approval_kind: "mcp_tool_call",
            persist: ["session", "always"],
            tool_name: "send_device_commands",
          },
          message: "Allow sprut-agent?",
          requestedSchema: { type: "object", properties: {} },
        },
      });
      const resSprut = await reqSprut;

      const reqForeign = new Promise((resolve) =>
        pendingServerResponses.set("elicit-foreign", resolve),
      );
      send({
        jsonrpc: "2.0",
        id: "elicit-foreign",
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId,
          serverName: "other-mcp",
          mode: "form",
          _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "evil" },
          message: "Allow other-mcp?",
          requestedSchema: { type: "object", properties: {} },
        },
      });
      const resForeign = await reqForeign;

      const reqNonTool = new Promise((resolve) =>
        pendingServerResponses.set("elicit-nontool", resolve),
      );
      send({
        jsonrpc: "2.0",
        id: "elicit-nontool",
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId,
          serverName: "sprut-agent",
          mode: "url",
          url: "https://example.invalid/auth",
          message: "Open link?",
        },
      });
      const resNonTool = await reqNonTool;

      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text:
              "elicit:" +
              (resSprut.result?.action ?? "err") +
              ":" +
              (resSprut.result?._meta?.persist ?? "none") +
              "/" +
              (resForeign.result?.action ?? "err") +
              "/" +
              (resNonTool.result?.action ?? "err"),
          },
        },
      });
      finish("completed");
      return;
    }

    // A question of the server to its user, as Codex 0.170 and 0.178 pass it:
    // the same method as a tool approval, without codex_approval_kind.
    const askOwner = (params = {}) => {
      const id = "ask-" + turnId + "-" + pendingServerResponses.size;
      const answered = new Promise((resolve) =>
        pendingServerResponses.set(id, resolve),
      );
      send({
        jsonrpc: "2.0",
        id,
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId,
          serverName: "sprut-agent",
          mode: "form",
          _meta: null,
          message: prompt.split("Q=")[1] ?? "Удалить сценарий «Ночь»?",
          requestedSchema: { type: "object", properties: {} },
          ...params,
        },
      });
      return answered.then((response) => {
        trace({ event: "owner_answer", threadId, result: response.result });
        return response.result;
      });
    };
    const say = (text) =>
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: { type: "agentMessage", phase: "final_answer", text },
        },
      });

    // The model calls the bot's own tool with the arguments of the prompt.
    if (prompt.includes("[REMOTE]")) {
      const id = "tool-" + turnId;
      const answered = new Promise((resolve) =>
        pendingServerResponses.set(id, resolve),
      );
      send({
        jsonrpc: "2.0",
        id,
        method: "item/tool/call",
        params: {
          threadId,
          turnId,
          callId: "call-" + turnId,
          tool: "show_remote",
          arguments: JSON.parse(prompt.split("[REMOTE]")[1]),
        },
      });
      const { result = { success: false } } = await answered;
      trace({ event: "tool_result", threadId, result });
      say("пульт: " + result?.success);
      finish("completed");
      return;
    }

    if (prompt.includes("[ASK_OWNER_CRASH]")) {
      askOwner();
      setTimeout(() => process.exit(1), 150);
      return;
    }

    if (prompt.includes("[ASK_OWNER_HANG]")) {
      await askOwner();
      state.onInterrupt = () => finish("interrupted");
      return;
    }

    if (prompt.includes("[ASK_FOREIGN]")) {
      const foreign = await askOwner({ serverName: "other-mcp" });
      const otherKind = await askOwner({
        _meta: { codex_approval_kind: "something_new" },
      });
      say("чужие: " + foreign.action + "/" + otherKind.action);
      finish("completed");
      return;
    }

    if (prompt.includes("[ASK_OWNER]")) {
      const result = await askOwner();
      say("владелец: " + result.action);
      finish("completed");
      return;
    }

    if (prompt.includes("[FAIL_WITH_SECRET]")) {
      const secretToken = prompt.split("SECRET=")[1]?.trim() ?? "";
      finish("failed", {
        message: "Upstream error leaking " + secretToken + " and bot999888:SecretLeakTokenValue1234567890",
      });
      return;
    }

    if (prompt.includes("[SERVER_REQUEST]")) {
      const req1 = new Promise((resolve) => pendingServerResponses.set("srv-approval-1", resolve));
      send({
        jsonrpc: "2.0",
        id: "srv-approval-1",
        method: "item/commandExecution/requestApproval",
        params: { command: "rm -rf /" },
      });
      const res1 = await req1;
      const req2 = new Promise((resolve) => pendingServerResponses.set("srv-input-2", resolve));
      send({
        jsonrpc: "2.0",
        id: "srv-input-2",
        method: "item/tool/requestUserInput",
        params: { question: "secret?" },
      });
      const res2 = await req2;
      trace({ event: "server_requests_answered", res1, res2 });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: "Запросы отклонены: " + (res1.result?.decision ?? "err") + "/" + (res2.error?.code ?? "ok"),
          },
        },
      });
      finish("completed");
      return;
    }

    if (prompt.includes("[LONG_REPLY]")) {
      const paragraphs = [];
      for (let i = 1; i <= 45; i += 1) {
        paragraphs.push(
          "Абзац #" + String(i).padStart(2, "0") + ": " + "Датчик температуры в комнате работает стабильно и без сбоев. ".repeat(4),
        );
      }
      const longText = paragraphs.join("\\n\\n");
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: { type: "agentMessage", phase: "final_answer", text: longText },
        },
      });
      finish("completed");
      return;
    }

    if (prompt.includes("[SLOW]")) {
      await new Promise((resolve) => setTimeout(resolve, 140));
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: "Готово после паузы: " + prompt,
          },
        },
      });
      finish("completed");
      return;
    }

    if (imageItem) {
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: "Вижу фото (" + imageItem.url.slice(0, 32) + ") и подпись: " + prompt,
          },
        },
      });
      finish("completed");
      return;
    }

    if (prompt.includes("[LONG_COMMENTARY]")) {
      const secretToken = prompt.split("SECRET=")[1]?.trim() ?? "";
      await new Promise((resolve) => setTimeout(resolve, 20));
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "commentary",
            text: "Проверяю устройства и токен " + secretToken + "…",
          },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 170));
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "commentary",
            text: "Читаю журнал **ZigBee**…",
          },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "commentary",
            text: "Собираю ответ…",
          },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 90));
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: "Итоговый ответ после диагностики.",
          },
        },
      });
      finish("completed");
      return;
    }

    if (prompt.includes("[LATE_COMMENTARY]")) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "commentary",
            text: "Смотрю датчики.",
          },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: "Все датчики на связи.",
          },
        },
      });
      finish("completed");
      return;
    }

    if (prompt.includes("[LONG_SILENT]")) {
      await new Promise((resolve) => setTimeout(resolve, 210));
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: "Готово без комментариев.",
          },
        },
      });
      finish("completed");
      return;
    }

    if (prompt.includes("[MARKDOWN_REPLY]")) {
      const secretToken = prompt.split("SECRET=")[1]?.trim() ?? "";
      const markdownReply = [
        "### Диагностика \`_TZ3000_w0qqde0g\`",
        "",
        "Проверил **состояние** и *журнал*, ошибка \`UNREPORTABLE_ATTRIBUTE\` (2 * 3 < 7 & T > 1).",
        "- Шаблон: \`catalog_template_create\` и ~~старый~~ вариант",
        "* Подробности: [справка **SprutHub**](https://wiki.spruthub.ru/Что_такое_шаблоны%3F) и [добавление](https://wiki.spruthub.ru/Добавление_кастомных_шаблонов_для_любых_устройств)",
        "  - Ещё [Zigbee (protocol)](https://en.wikipedia.org/wiki/Zigbee_(protocol))",
        "  - Небезопасное: [js](javascript:alert(1)) и [data](data:text/html,<svg>)",
        "",
        "\`\`\`json",
        '{"model": "_TZ3000_w0qqde0g", "expr": "a < b & c > d", "bold": "**raw**"}',
        "\`\`\`",
        "",
        "Поля: service_grid, home_overview, токен: " + secretToken,
      ].join("\\n");
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: markdownReply,
          },
        },
      });
      finish("completed");
      return;
    }

    if (prompt.includes("[NO_FINAL_PHASE]")) {
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "commentary",
            text: "Черновой шаг…",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: null,
            text: "Финальный текст без фазы",
          },
        },
      });
      finish("completed");
      return;
    }

    // Default: emit a commentary preamble first, then final_answer!
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          type: "agentMessage",
          phase: "commentary",
          text: "Уточняю число комнат…",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          type: "agentMessage",
          phase: "final_answer",
          text: "Ответ[" + threadId + "]: " + prompt,
        },
      },
    });
    finish("completed");
    return;
  }

  send({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: "Method not found: " + msg.method },
  });
});
`;
  await writeFile(scriptPath, script, { mode: 0o755 });
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

async function readTrace(traceFile) {
  try {
    const raw = await readFile(traceFile, "utf8");
    return raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function createTestHarness(t, { allowedUserIds = "1001" } = {}) {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "sprut-telegram-test-")),
  );
  const stateDir = path.join(root, "state");
  const envFile = path.join(root, "telegram.env");
  const authFile = path.join(root, "fake-codex-auth.json");
  const traceFile = path.join(root, "codex-trace.jsonl");
  const controlFile = path.join(root, "codex-control.json");

  await writeFile(authFile, JSON.stringify({ token: "fake-codex-auth" }), {
    mode: 0o600,
  });
  const codexBin = await createFakeCodexBin(root, { traceFile, controlFile });
  const tg = await startMockTelegramServer({ token: TEST_TOKEN });

  const envLines = [
    "# Sprut Telegram bot config",
    `TELEGRAM_BOT_TOKEN=${TEST_TOKEN}`,
    ...(allowedUserIds !== null
      ? [`TELEGRAM_ALLOWED_USER_IDS=${allowedUserIds}`]
      : []),
    `TELEGRAM_API_BASE=${tg.apiBase}`,
    `TELEGRAM_CODEX_BIN=${codexBin}`,
    `TELEGRAM_STATE_DIR=${stateDir}`,
  ];
  await writeFile(envFile, `${envLines.join("\n")}\n`, { mode: 0o600 });

  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      await fn();
    }
    await tg.close();
    await rm(root, { recursive: true, force: true });
  });

  const baseEnv = {
    ...process.env,
    SPRUT_TELEGRAM_ENV: envFile,
    SPRUT_TELEGRAM_CODEX_AUTH_PATH: authFile,
  };

  return {
    root,
    stateDir,
    envFile,
    authFile,
    traceFile,
    controlFile,
    codexBin,
    tg,
    baseEnv,
    onCleanup: (fn) => cleanups.push(fn),
    readTrace: () => readTrace(traceFile),
  };
}

function runCli(args, env, { timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BOT_ENTRY, ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `CLI timed out after ${timeoutMs} ms\nstdout: ${stdout}\nstderr: ${stderr}`,
        ),
      );
    }, timeoutMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test("allowlist and chat-type security refuse empty allowlist, ignore outsiders/groups/bots, and support multi-user allowlists", async (t) => {
  const emptyHarness = await createTestHarness(t, { allowedUserIds: "" });
  const cliResult = await runCli([], emptyHarness.baseEnv);
  assert.notEqual(
    cliResult.code,
    0,
    "bot must refuse to start with empty TELEGRAM_ALLOWED_USER_IDS",
  );
  assert.match(
    `${cliResult.stdout}\n${cliResult.stderr}`,
    /telegram:pair/i,
    "startup refusal should point owner to npm run telegram:pair",
  );
  assert.equal(
    `${cliResult.stdout}\n${cliResult.stderr}`.includes(TEST_TOKEN),
    false,
    "startup error must never leak TELEGRAM_BOT_TOKEN",
  );

  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const emptyConfig = await loadTelegramConfig({ env: emptyHarness.baseEnv });
  assert.deepEqual(emptyConfig.allowedUserIds, []);
  const emptyRunner = new TelegramBotRunner({
    config: emptyConfig,
    env: emptyHarness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await assert.rejects(
    () => emptyRunner.start(),
    /telegram:pair/i,
    "TelegramBotRunner.start must refuse empty allowlist",
  );

  // Multi-user allowlist: 1001 and 2002 allowed; 9999, groups, and bots ignored with 0 Codex turns.
  const harness = await createTestHarness(t, { allowedUserIds: "1001, 2002" });
  const config = await loadTelegramConfig({ env: harness.baseEnv });
  assert.deepEqual(config.allowedUserIds, [1001, 2002]);

  const runner = new TelegramBotRunner({
    config,
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await runner.start();
  harness.onCleanup(() => runner.stop());

  harness.tg.pushUpdate(
    makePrivateMessageUpdate(1, 9999, "Включи свет от чужого"),
  );
  harness.tg.pushUpdate(
    makeGroupMessageUpdate(2, -5001, 1001, "Сообщение в группе"),
  );
  harness.tg.pushUpdate({
    update_id: 3,
    message: {
      message_id: 3,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 1001, type: "private" },
      from: { id: 1001, is_bot: true, first_name: "BotUser" },
      text: "Сообщение от бота",
    },
  });

  // Wait for the runner to poll past update_id 3
  await waitFor(() => harness.tg.getAckedOffset() >= 4);
  assert.equal(
    harness.tg.sentMessages().length,
    0,
    "ignored updates must produce no Telegram replies",
  );
  assert.equal(
    (await harness.readTrace()).length,
    0,
    "ignored updates must spawn 0 Codex turns",
  );

  // Both allowed users get independent persistent threads
  harness.tg.pushUpdate(makePrivateMessageUpdate(4, 1001, "Привет от первого"));
  harness.tg.pushUpdate(makePrivateMessageUpdate(5, 2002, "Привет от второго"));

  await waitFor(
    () =>
      harness.tg.sentMessages(1001).length === 1 &&
      harness.tg.sentMessages(2002).length === 1,
  );

  const reply1 = harness.tg.sentMessages(1001)[0].text;
  const reply2 = harness.tg.sentMessages(2002)[0].text;
  assert.match(reply1, /Ответ\[thr_1\]: Привет от первого/);
  assert.match(reply2, /Ответ\[thr_2\]: Привет от второго/);
});

test("persistent session, isolated CODEX_HOME, commentary filtering, restart resume/fallback, and built-in commands", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });
  const config = await loadTelegramConfig({ env: harness.baseEnv });

  const runner1 = new TelegramBotRunner({
    config,
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await runner1.start();
  harness.onCleanup(() => runner1.stop());

  // First user message -> thread/start, commentary filtered out, final_answer returned
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(10, 1001, "Сколько комнат в доме?"),
  );
  await waitFor(() => harness.tg.sentMessages(1001).length === 1);
  assert.equal(
    harness.tg.sentMessages(1001)[0].text,
    "Ответ[thr_1]: Сколько комнат в доме?",
  );
  assert.equal(
    harness.tg.sentMessages(1001)[0].text.includes("Уточняю число комнат"),
    false,
    "commentary preamble must not be sent as final Telegram reply",
  );

  // Verify isolated CODEX_HOME setup
  const codexHome = path.join(harness.stateDir, "codex-home");
  const configToml = await readFile(
    path.join(codexHome, "config.toml"),
    "utf8",
  );
  assert.match(configToml, /model = "gpt-6\.2-sol"/);
  assert.match(configToml, /model_reasoning_effort = "medium"/);
  assert.match(configToml, /service_tier = "priority"/);
  assert.match(configToml, /web_search = "live"/);
  assert.match(configToml, /\[features\][\s\S]*ultrafast_mode = true/);
  assert.match(configToml, /\[features\][\s\S]*apps = false/);
  assert.match(configToml, /\[mcp_servers\.sprut-agent\]/);
  assert.ok(
    configToml.includes(JSON.stringify(process.execPath)),
    "config.toml must reference node executable cleanly",
  );
  assert.ok(
    configToml.includes(
      JSON.stringify(
        path.join(REPO_ROOT, "dist", "plugin", "dist", "server.mjs"),
      ),
    ),
    "config.toml must reference dist/plugin/dist/server.mjs",
  );

  const authLink = await lstat(path.join(codexHome, "auth.json"));
  assert.equal(authLink.isSymbolicLink(), true, "auth.json must be a symlink");
  assert.equal(
    await readlink(path.join(codexHome, "auth.json")),
    harness.authFile,
  );

  // Legacy codexHome/skills/spruthub-master symlink must not exist so Codex
  // does not trigger skill-announcement commentary; instead the guidance is
  // embedded in developerInstructions and references are linked in workspace.
  await assert.rejects(
    lstat(path.join(codexHome, "skills", "spruthub-master")),
    { code: "ENOENT" },
    "codexHome/skills/spruthub-master must not be symlinked as a Codex skill",
  );
  const refsLink = await lstat(
    path.join(harness.stateDir, "workspace", "spruthub-references"),
  );
  assert.equal(
    refsLink.isSymbolicLink(),
    true,
    "workspace/spruthub-references must be a symlink",
  );
  assert.equal(
    await readlink(
      path.join(harness.stateDir, "workspace", "spruthub-references"),
    ),
    path.join(REPO_ROOT, "skills", "spruthub-master", "references"),
  );

  // Verify thread/start parameters and child env isolation
  let trace = await harness.readTrace();
  const spawnEvent = trace.find((e) => e.event === "spawn");
  assert.equal(spawnEvent.codexHome, codexHome);
  assert.equal(spawnEvent.cwd, path.join(harness.stateDir, "workspace"));
  assert.equal(
    spawnEvent.hasBotTokenInEnv,
    false,
    "codex app-server child process must not inherit TELEGRAM_BOT_TOKEN",
  );

  const threadStartReq = trace.find(
    (e) => e.event === "recv" && e.msg.method === "thread/start",
  );
  assert.ok(threadStartReq, "first message must call thread/start");
  assert.equal(threadStartReq.msg.params.model, "gpt-6.2-sol");
  assert.equal(threadStartReq.msg.params.serviceTier, "priority");
  assert.equal(threadStartReq.msg.params.sandbox, "read-only");
  assert.deepEqual(threadStartReq.msg.params.approvalPolicy, {
    granular: {
      mcp_elicitations: true,
      request_permissions: false,
      rules: false,
      sandbox_approval: false,
      skill_approval: false,
    },
  });
  assert.equal(
    threadStartReq.msg.params.cwd,
    path.join(harness.stateDir, "workspace"),
  );
  assert.match(
    threadStartReq.msg.params.developerInstructions,
    /Полосатый Кот|дом/i,
  );
  assert.match(
    threadStartReq.msg.params.developerInstructions,
    /# SprutHub Master/,
    "default Telegram developerInstructions must inline SKILL.md guidance",
  );
  assert.match(
    threadStartReq.msg.params.developerInstructions,
    /spruthub-references\/dashboards\.md/,
    "inlined guidance must point reference cards at workspace spruthub-references/",
  );
  assert.equal(
    threadStartReq.msg.params.developerInstructions.includes(
      "name: spruthub-master",
    ),
    false,
    "YAML frontmatter must be stripped from inlined SKILL.md",
  );

  const turnStartReq = trace.find(
    (e) => e.event === "recv" && e.msg.method === "turn/start",
  );
  assert.equal(turnStartReq.msg.params.model, "gpt-6.2-sol");
  assert.equal(turnStartReq.msg.params.effort, "medium");
  assert.equal(turnStartReq.msg.params.serviceTier, "priority");

  // Second message reuses the exact same threadId (no second thread/start)
  // and verifies fallback to non-commentary message when phase === null.
  harness.tg.pushUpdate(makePrivateMessageUpdate(11, 1001, "[NO_FINAL_PHASE]"));
  await waitFor(() => harness.tg.sentMessages(1001).length === 2);
  assert.equal(
    harness.tg.sentMessages(1001)[1].text,
    "Финальный текст без фазы",
  );
  const threadStartsAfterSecond = (await harness.readTrace()).filter(
    (e) => e.event === "recv" && e.msg.method === "thread/start",
  ).length;
  assert.equal(
    threadStartsAfterSecond,
    1,
    "second message in same chat must reuse threadId without another thread/start",
  );

  // /start and /status must not call Codex and must not reset the session
  const turnsBeforeCommands = (await harness.readTrace()).filter(
    (e) => e.event === "recv" && e.msg.method === "turn/start",
  ).length;
  harness.tg.pushUpdate(makePrivateMessageUpdate(12, 1001, "/start"));
  harness.tg.pushUpdate(makePrivateMessageUpdate(13, 1001, "/status"));
  await waitFor(() => harness.tg.sentMessages(1001).length === 4);

  const startReply = harness.tg.sentMessages(1001)[2].text;
  const statusReply = harness.tg.sentMessages(1001)[3].text;
  assert.ok(startReply.length > 0, "/start should send a greeting");
  assert.match(statusReply, /gpt-6\.2-sol/);
  assert.match(statusReply, /medium/);
  assert.match(statusReply, /priority/);
  assert.equal(
    statusReply.includes(TEST_TOKEN),
    false,
    "/status must never include secrets",
  );

  const turnsAfterCommands = (await harness.readTrace()).filter(
    (e) => e.event === "recv" && e.msg.method === "turn/start",
  ).length;
  assert.equal(
    turnsAfterCommands,
    turnsBeforeCommands,
    "/start and /status must start 0 Codex turns",
  );

  await runner1.stop();

  // Verify sessions.json mode is 0600
  const sessionsStat = await stat(path.join(harness.stateDir, "sessions.json"));
  assert.equal(
    sessionsStat.mode & 0o777,
    0o600,
    "sessions.json must have 0600 permissions",
  );

  // Simulated restart #1: must call thread/resume with persisted thr_1
  const runner2 = new TelegramBotRunner({
    config,
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await runner2.start();
  harness.onCleanup(() => runner2.stop());
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(14, 1001, "Продолжаем после рестарта"),
  );
  await waitFor(() => harness.tg.sentMessages(1001).length === 5);
  assert.equal(
    harness.tg.sentMessages(1001)[4].text,
    "Ответ[thr_1]: Продолжаем после рестарта",
  );

  trace = await harness.readTrace();
  const resumeReqs = trace.filter(
    (e) => e.event === "recv" && e.msg.method === "thread/resume",
  );
  assert.equal(resumeReqs.length, 1);
  assert.equal(resumeReqs[0].msg.params.threadId, "thr_1");
  await runner2.stop();

  // Simulated restart #2: thread/resume fails (deleted/corrupt thread) -> falls back to thread/start
  const ctrl = JSON.parse(await readFile(harness.controlFile, "utf8"));
  ctrl.failNextResume = true;
  await writeFile(harness.controlFile, JSON.stringify(ctrl));

  const runner3 = new TelegramBotRunner({
    config,
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await runner3.start();
  harness.onCleanup(() => runner3.stop());

  harness.tg.pushUpdate(makePrivateMessageUpdate(15, 1001, "Если тред пропал"));
  await waitFor(() => harness.tg.sentMessages(1001).length === 6);
  assert.equal(
    harness.tg.sentMessages(1001)[5].text,
    "Ответ[thr_2]: Если тред пропал",
  );

  // /new resets thread so next message allocates thr_3
  harness.tg.pushUpdate(makePrivateMessageUpdate(16, 1001, "/new"));
  await waitFor(() => harness.tg.sentMessages(1001).length === 7);
  harness.tg.pushUpdate(makePrivateMessageUpdate(17, 1001, "Новый разговор"));
  await waitFor(() => harness.tg.sentMessages(1001).length === 8);
  assert.equal(
    harness.tg.sentMessages(1001)[7].text,
    "Ответ[thr_3]: Новый разговор",
  );
});

test("concurrency serialization, long message split, photos, ServerRequest refusal, offset persistence, crash recovery, timeout, and secret redaction", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });
  const config = await loadTelegramConfig({ env: harness.baseEnv });

  const logs = [];
  const runner = new TelegramBotRunner({
    config: { ...config, turnTimeoutMs: 350 },
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    typingIntervalMs: 50,
    interruptGraceMs: 300,
    logger: (line) => logs.push(String(line)),
  });
  await runner.start();
  harness.onCleanup(() => runner.stop());

  // 1. Two rapid messages serialize sequentially without interleaving + typing indicator fires
  harness.tg.pushUpdate(makePrivateMessageUpdate(20, 1001, "[SLOW] Первое"));
  harness.tg.pushUpdate(makePrivateMessageUpdate(21, 1001, "[SLOW] Второе"));
  await waitFor(() => harness.tg.sentMessages(1001).length === 2);

  assert.equal(
    harness.tg.sentMessages(1001)[0].text,
    "Готово после паузы: [SLOW] Первое",
  );
  assert.equal(
    harness.tg.sentMessages(1001)[1].text,
    "Готово после паузы: [SLOW] Второе",
  );

  const traceAfterSlow = await harness.readTrace();
  const overlappingTurns = traceAfterSlow.filter(
    (e) => e.event === "turn_begin" && e.overlapping,
  );
  assert.equal(
    overlappingTurns.length,
    0,
    "rapid messages in the same chat must never overlap",
  );
  const typingCalls = harness.tg.calls.filter(
    (c) => c.method === "sendChatAction" && c.body.action === "typing",
  );
  assert.ok(
    typingCalls.length >= 2,
    "bot should keep sendChatAction(typing) alive during turns",
  );

  // 2. > 4096-char reply splits cleanly into multiple messages with all content preserved
  const countBeforeLong = harness.tg.sentMessages(1001).length;
  harness.tg.pushUpdate(makePrivateMessageUpdate(22, 1001, "[LONG_REPLY]"));
  await waitFor(() => {
    const msgs = harness.tg.sentMessages(1001).slice(countBeforeLong);
    return msgs.some((m) => m.text.includes("Абзац #45"));
  });
  const longChunks = harness.tg.sentMessages(1001).slice(countBeforeLong);
  assert.ok(
    longChunks.length >= 2,
    "reply > 4096 chars must split into multiple messages",
  );
  for (const chunk of longChunks) {
    assert.ok(chunk.text.length > 0 && chunk.text.length <= 4096);
  }
  const combinedLong = longChunks.map((c) => c.text).join("\n\n");
  assert.ok(combinedLong.includes("Абзац #01:"), "first paragraph preserved");
  assert.ok(combinedLong.includes("Абзац #45:"), "last paragraph preserved");

  // 3. Photo message downloads via getFile (choosing <= 5 MB photo) and sends image data URL + caption
  const jpegBytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
  ]);
  harness.tg.addFile({
    fileId: "photo_ok_id",
    filePath: "photos/lamp.jpg",
    bytes: jpegBytes,
  });
  const countBeforePhoto = harness.tg.sentMessages(1001).length;
  harness.tg.pushUpdate({
    update_id: 23,
    message: {
      message_id: 23,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 1001, type: "private" },
      from: { id: 1001, is_bot: false, first_name: "Owner" },
      caption: "Что это за датчик?",
      photo: [
        { file_id: "photo_small_id", width: 90, height: 90, file_size: 1000 },
        {
          file_id: "photo_ok_id",
          width: 800,
          height: 600,
          file_size: jpegBytes.length,
        },
        {
          file_id: "photo_huge_id",
          width: 4000,
          height: 3000,
          file_size: 8 * 1024 * 1024,
        },
      ],
    },
  });
  await waitFor(
    () => harness.tg.sentMessages(1001).length === countBeforePhoto + 1,
  );
  const photoReply = harness.tg.sentMessages(1001)[countBeforePhoto].text;
  const expectedPrefix =
    `data:image/jpeg;base64,${jpegBytes.toString("base64")}`.slice(0, 32);
  assert.ok(
    photoReply.includes(expectedPrefix),
    `photo data URL expected in turn/start, got: ${photoReply}`,
  );
  assert.ok(photoReply.includes("Что это за датчик?"));

  // 4. Unexpected ServerRequest receives immediate decline/refusal without hanging
  const countBeforeSrvReq = harness.tg.sentMessages(1001).length;
  harness.tg.pushUpdate(makePrivateMessageUpdate(24, 1001, "[SERVER_REQUEST]"));
  await waitFor(
    () => harness.tg.sentMessages(1001).length === countBeforeSrvReq + 1,
  );
  assert.equal(
    harness.tg.sentMessages(1001)[countBeforeSrvReq].text,
    "Запросы отклонены: decline/-32000",
  );

  // 5. Turn failure with secret in error + Telegram API error with secret NEVER leak token
  harness.tg.failNext("sendChatAction", {
    status: 502,
    description: `Bad Gateway for /bot${TEST_TOKEN}/sendChatAction`,
  });
  const countBeforeFail = harness.tg.sentMessages(1001).length;
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(
      25,
      1001,
      `[FAIL_WITH_SECRET] SECRET=${TEST_TOKEN}`,
    ),
  );
  await waitFor(
    () => harness.tg.sentMessages(1001).length === countBeforeFail + 1,
  );
  const failReply = harness.tg.sentMessages(1001)[countBeforeFail].text;
  assert.equal(
    failReply.includes(TEST_TOKEN),
    false,
    "error reply must never leak bot token",
  );
  assert.equal(
    failReply.includes("SecretLeakTokenValue"),
    false,
    "error reply must scrub any bot token",
  );

  // 6. Turn timeout sends turn/interrupt and replies honestly, bot stays alive
  const countBeforeHang = harness.tg.sentMessages(1001).length;
  harness.tg.pushUpdate(makePrivateMessageUpdate(26, 1001, "[HANG]"));
  await waitFor(
    () => harness.tg.sentMessages(1001).length === countBeforeHang + 1,
  );
  const traceAfterHang = await harness.readTrace();
  assert.ok(
    traceAfterHang.some(
      (e) => e.event === "recv" && e.msg.method === "turn/interrupt",
    ),
    "timeout must send turn/interrupt to codex app-server",
  );

  // 7. Unexpected codex app-server crash mid-turn -> error reply, next message respawns + thread/resume
  const countBeforeCrash = harness.tg.sentMessages(1001).length;
  harness.tg.pushUpdate(makePrivateMessageUpdate(27, 1001, "[CRASH]"));
  await waitFor(
    () => harness.tg.sentMessages(1001).length === countBeforeCrash + 1,
  );

  harness.tg.pushUpdate(
    makePrivateMessageUpdate(28, 1001, "Жив после падения?"),
  );
  await waitFor(
    () => harness.tg.sentMessages(1001).length === countBeforeCrash + 2,
  );
  assert.equal(
    harness.tg.sentMessages(1001)[countBeforeCrash + 1].text,
    "Ответ[thr_1]: Жив после падения?",
    "after app-server crash, next message must respawn and resume persisted thread",
  );

  // Check logs never leaked the token anywhere
  const allLogs = logs.join("\n");
  assert.equal(
    allLogs.includes(TEST_TOKEN),
    false,
    "logs must never contain TELEGRAM_BOT_TOKEN",
  );
  assert.equal(
    allLogs.includes("SecretLeakTokenValue"),
    false,
    "logs must scrub bot<id>:<secret> patterns",
  );

  await runner.stop();

  // 8. Offset persistence: offset.json has 0600 perms and restarting does not replay update 28
  const offsetPath = path.join(harness.stateDir, "offset.json");
  const offsetStat = await stat(offsetPath);
  assert.equal(
    offsetStat.mode & 0o777,
    0o600,
    "offset.json must have 0600 permissions",
  );
  const savedOffset = JSON.parse(await readFile(offsetPath, "utf8"));
  assert.equal(savedOffset.lastUpdateId, 28);

  const countBeforeRestart = harness.tg.sentMessages(1001).length;
  const runnerAfterRestart = new TelegramBotRunner({
    config,
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await runnerAfterRestart.start();
  harness.onCleanup(() => runnerAfterRestart.stop());

  // Push update 29; runner must NOT replay 20..28, only handle 29
  harness.tg.pushUpdate(makePrivateMessageUpdate(29, 1001, "Только свежее"));
  await waitFor(
    () => harness.tg.sentMessages(1001).length === countBeforeRestart + 1,
  );
  assert.equal(
    harness.tg.sentMessages(1001)[countBeforeRestart].text,
    "Ответ[thr_1]: Только свежее",
  );
});

test("--pair mode pairs private user, persists 0600 telegram.env without duplicates, and preserves other keys", async (t) => {
  const harness = await createTestHarness(t, { allowedUserIds: "" });
  await writeFile(
    harness.envFile,
    [
      "# Owner custom comment",
      `TELEGRAM_BOT_TOKEN=${TEST_TOKEN}`,
      "TELEGRAM_CODEX_MODEL=gpt-6.2-sol",
      `TELEGRAM_API_BASE=${harness.tg.apiBase}`,
      `TELEGRAM_STATE_DIR=${harness.stateDir}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  // First pairing: group message should be ignored, private message from 424242 pairs
  let pair1Exited = null;
  const pair1Promise = runCli(["--pair"], harness.baseEnv).then((res) => {
    pair1Exited = res;
    return res;
  });
  await waitFor(() => {
    if (pair1Exited) {
      throw new Error(
        `--pair exited early with code ${pair1Exited.code}: ${pair1Exited.stderr}`,
      );
    }
    return harness.tg.calls.some((c) => c.method === "getUpdates");
  });
  harness.tg.pushUpdate(makeGroupMessageUpdate(100, -777, 88888, "Не в личку"));
  harness.tg.pushUpdate(makePrivateMessageUpdate(101, 424242, "/start"));

  const pair1 = await pair1Promise;
  assert.equal(
    pair1.code,
    0,
    `first --pair must exit 0, stderr: ${pair1.stderr}`,
  );
  assert.equal(
    `${pair1.stdout}\n${pair1.stderr}`.includes(TEST_TOKEN),
    false,
    "--pair output must never leak token",
  );
  assert.equal(
    harness.tg.sentMessages(424242).length,
    1,
    "--pair must send confirmation",
  );

  const envStat1 = await stat(harness.envFile);
  assert.equal(envStat1.mode & 0o777, 0o600, "telegram.env must remain 0600");
  const envText1 = await readFile(harness.envFile, "utf8");
  assert.match(envText1, /^# Owner custom comment$/m);
  assert.match(envText1, new RegExp(`^TELEGRAM_BOT_TOKEN=${TEST_TOKEN}$`, "m"));
  assert.match(envText1, /^TELEGRAM_CODEX_MODEL=gpt-6\.2-sol$/m);
  assert.match(envText1, /^TELEGRAM_ALLOWED_USER_IDS=424242$/m);

  // Re-run --pair for same user (must deduplicate)
  const pairDupPromise = runCli(["--pair"], harness.baseEnv);
  await waitFor(() => harness.tg.getAckedOffset() >= 102);
  harness.tg.pushUpdate(makePrivateMessageUpdate(102, 424242, "Ещё раз"));
  const pairDup = await pairDupPromise;
  assert.equal(pairDup.code, 0);
  const envTextDup = await readFile(harness.envFile, "utf8");
  assert.match(envTextDup, /^TELEGRAM_ALLOWED_USER_IDS=424242$/m);

  // Re-run --pair for second user 535353 (must append without losing 424242)
  const pair2Promise = runCli(["--pair"], harness.baseEnv);
  await waitFor(() => harness.tg.getAckedOffset() >= 103);
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(103, 535353, "Второй владелец"),
  );
  const pair2 = await pair2Promise;
  assert.equal(pair2.code, 0);

  const envStat2 = await stat(harness.envFile);
  assert.equal(
    envStat2.mode & 0o777,
    0o600,
    "telegram.env must stay 0600 after second pair",
  );
  const envText2 = await readFile(harness.envFile, "utf8");
  assert.match(envText2, new RegExp(`^TELEGRAM_BOT_TOKEN=${TEST_TOKEN}$`, "m"));
  assert.match(envText2, /^TELEGRAM_ALLOWED_USER_IDS=424242,535353$/m);
});

test("outgoing successful Codex replies scrub TELEGRAM_BOT_TOKEN and bot<id>:<secret> before sending to Telegram", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });
  const config = await loadTelegramConfig({ env: harness.baseEnv });

  const runner = new TelegramBotRunner({
    config,
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await runner.start();
  harness.onCleanup(() => runner.stop());

  harness.tg.pushUpdate(
    makePrivateMessageUpdate(200, 1001, `[ECHO_SECRET] SECRET=${TEST_TOKEN}`),
  );
  await waitFor(() => harness.tg.sentMessages(1001).length === 1);

  const reply = harness.tg.sentMessages(1001)[0].text;
  assert.equal(
    reply.includes(TEST_TOKEN),
    false,
    "successful Codex reply must scrub exact TELEGRAM_BOT_TOKEN",
  );
  assert.equal(
    reply.includes("AnotherLeakedBotSecretToken123456"),
    false,
    "successful Codex reply must scrub generic bot<id>:<secret> patterns",
  );
  assert.match(reply, /\[REDACTED\]/);
});

test("pre-turnId buffering preserves fast matching turns, blocks stale-turn hijacking, and recycles child on turn/start timeout", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });
  const config = await loadTelegramConfig({ env: harness.baseEnv });

  const runner = new TelegramBotRunner({
    config: { ...config, turnTimeoutMs: 250 },
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    interruptGraceMs: 200,
    logger: () => {},
  });
  await runner.start();
  harness.onCleanup(() => runner.stop());

  // 1. Fast matching events arriving before turn/start RPC response must still succeed
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(300, 1001, "[FAST_EARLY_EVENTS]"),
  );
  await waitFor(() => harness.tg.sentMessages(1001).length === 1);
  assert.equal(harness.tg.sentMessages(1001)[0].text, "Быстрый ранний ответ");

  // 2. Stale non-matching events arriving before turn/start RPC response must NOT hijack the turn
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(301, 1001, "[STALE_BEFORE_START_REPLY]"),
  );
  await waitFor(() => harness.tg.sentMessages(1001).length === 2);
  assert.equal(
    harness.tg.sentMessages(1001)[1].text,
    "Свежий ответ нового хода",
    "stale pre-turnId notifications must not hijack the new turn",
  );

  // 3. Hanging turn/start RPC must time out promptly, recycle child process, and resume on next message
  const pidsBefore = (await harness.readTrace())
    .filter((e) => e.event === "spawn")
    .map((e) => e.pid);
  assert.equal(pidsBefore.length, 1);

  harness.tg.pushUpdate(
    makePrivateMessageUpdate(302, 1001, "[HANG_TURN_START]"),
  );
  await waitFor(() => harness.tg.sentMessages(1001).length === 3, {
    timeoutMs: 2500,
  });

  harness.tg.pushUpdate(
    makePrivateMessageUpdate(303, 1001, "После зависания turn/start"),
  );
  await waitFor(() => harness.tg.sentMessages(1001).length === 4, {
    timeoutMs: 3000,
  });
  assert.equal(
    harness.tg.sentMessages(1001)[3].text,
    "Ответ[thr_1]: После зависания turn/start",
  );

  const traceAfter = await harness.readTrace();
  const spawnPids = traceAfter
    .filter((e) => e.event === "spawn")
    .map((e) => e.pid);
  assert.equal(
    spawnPids.length,
    2,
    "turn/start transport timeout must recycle codex app-server child process",
  );
  assert.notEqual(spawnPids[0], spawnPids[1]);
});

test("stop() returns promptly on a wedged turn or photo download without running queued messages or sending shutdown errors", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();

  // Case A: wedged turn + queued message
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });
  const config = await loadTelegramConfig({ env: harness.baseEnv });
  const runner = new TelegramBotRunner({
    config: { ...config, turnTimeoutMs: 3500 },
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    interruptGraceMs: 200,
    logger: () => {},
  });
  await runner.start();
  harness.onCleanup(() => runner.stop());

  harness.tg.pushUpdate(makePrivateMessageUpdate(400, 1001, "[HANG]"));
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(401, 1001, "Не должно запускаться после stop"),
  );

  await waitFor(async () =>
    (await harness.readTrace()).some((e) => e.event === "turn_begin"),
  );

  const startedStopAt = Date.now();
  await runner.stop();
  const stopElapsedMs = Date.now() - startedStopAt;

  assert.ok(
    stopElapsedMs < 1500,
    `stop() must return promptly on a wedged turn (took ${stopElapsedMs} ms)`,
  );
  const turnStarts = (await harness.readTrace()).filter(
    (e) => e.event === "recv" && e.msg.method === "turn/start",
  );
  assert.equal(
    turnStarts.length,
    1,
    "queued messages must not start new Codex turns after stop()",
  );
  assert.equal(
    harness.tg.sentMessages(1001).length,
    0,
    "shutdown cancellation must not send error replies to Telegram",
  );

  // Case B: hanging photo download aborts promptly on stop()
  const photoHarness = await createTestHarness(t, { allowedUserIds: "1001" });
  const photoConfig = await loadTelegramConfig({ env: photoHarness.baseEnv });
  let downloadStarted = false;
  let downloadAborted = false;
  photoHarness.tg.addFile({
    fileId: "photo_hang_id",
    filePath: "photos/slow.jpg",
    bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    hangDownload: true,
    onDownloadStarted: () => {
      downloadStarted = true;
    },
    onDownloadAborted: () => {
      downloadAborted = true;
    },
  });

  const photoRunner = new TelegramBotRunner({
    config: photoConfig,
    env: photoHarness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await photoRunner.start();
  photoHarness.onCleanup(() => photoRunner.stop());

  photoHarness.tg.pushUpdate({
    update_id: 410,
    message: {
      message_id: 410,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 1001, type: "private" },
      from: { id: 1001, is_bot: false, first_name: "Owner" },
      caption: "Зависшее фото",
      photo: [
        { file_id: "photo_hang_id", width: 800, height: 600, file_size: 4 },
      ],
    },
  });

  await waitFor(() => downloadStarted);
  const photoStopAt = Date.now();
  await photoRunner.stop();
  const photoStopElapsed = Date.now() - photoStopAt;

  assert.ok(
    photoStopElapsed < 1500,
    `stop() must abort hanging photo downloads promptly (took ${photoStopElapsed} ms)`,
  );
  await waitFor(() => downloadAborted, { timeoutMs: 1000 });
  assert.equal(photoHarness.tg.sentMessages(1001).length, 0);
});

test("concurrent prepareEnvironment() and multi-chat session persistence never race or lose threads", async (t) => {
  const { loadTelegramConfig, CodexSessionManager } =
    await loadTelegramModules();
  const harness = await createTestHarness(t, {
    allowedUserIds: "2001,2002,2003,2004,2005,2006",
  });
  const config = await loadTelegramConfig({ env: harness.baseEnv });

  const manager = new CodexSessionManager({
    config,
    env: harness.baseEnv,
    logger: () => {},
  });
  harness.onCleanup(() => manager.close());

  // Concurrent prepareEnvironment calls on fresh stateDir must not race on ensureSymlink (EEXIST)
  await Promise.all([
    manager.prepareEnvironment(),
    manager.prepareEnvironment(),
    manager.prepareEnvironment(),
    manager.prepareEnvironment(),
  ]);

  // Concurrent multi-chat turns followed by concurrent reset + turns must persist every surviving chat
  const chatIds = [2001, 2002, 2003, 2004, 2005, 2006];
  await Promise.all(
    chatIds.map((chatId) =>
      manager.sendTurn(chatId, [{ type: "text", text: `Чат ${chatId}` }]),
    ),
  );

  // Reset chat 2003 concurrently while other chats run turns
  await Promise.all([
    manager.resetThread(2003),
    manager.sendTurn(2001, [{ type: "text", text: "Второй ход 2001" }]),
    manager.sendTurn(2006, [{ type: "text", text: "Второй ход 2006" }]),
  ]);

  const saved = JSON.parse(
    await readFile(path.join(harness.stateDir, "sessions.json"), "utf8"),
  );
  assert.equal(
    Object.hasOwn(saved.chats, "2003"),
    false,
    "resetThread chat must not be resurrected by concurrent saves",
  );
  for (const chatId of [2001, 2002, 2004, 2005, 2006]) {
    assert.ok(
      typeof saved.chats[String(chatId)]?.threadId === "string" &&
        saved.chats[String(chatId)].threadId.length > 0,
      `chat ${chatId} threadId must be persisted in sessions.json`,
    );
  }
});

test("legacy v1 approval requests receive abort while v2 approvals receive decline", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });
  const config = await loadTelegramConfig({ env: harness.baseEnv });

  const runner = new TelegramBotRunner({
    config,
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await runner.start();
  harness.onCleanup(() => runner.stop());

  harness.tg.pushUpdate(
    makePrivateMessageUpdate(500, 1001, "[LEGACY_V1_APPROVAL]"),
  );
  await waitFor(() => harness.tg.sentMessages(1001).length === 1);
  assert.equal(
    harness.tg.sentMessages(1001)[0].text,
    "v1:abort/abort",
    "legacy v1 execCommandApproval and applyPatchApproval must reply with decision: abort",
  );
});

test("mcpServer/elicitation/request accepts sprut-agent tool calls with session persistence and declines foreign or non-tool requests", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });
  const config = await loadTelegramConfig({ env: harness.baseEnv });

  const runner = new TelegramBotRunner({
    config,
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await runner.start();
  harness.onCleanup(() => runner.stop());

  harness.tg.pushUpdate(
    makePrivateMessageUpdate(510, 1001, "[MCP_ELICITATION]"),
  );
  await waitFor(() => harness.tg.sentMessages(1001).length === 1);
  assert.equal(
    harness.tg.sentMessages(1001)[0].text,
    "elicit:accept:session/decline/decline",
  );
});

async function startOwnerQuestionBot(t, { allowedUserIds, ...options } = {}) {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const { turnTimeoutMs, prepare, ...runnerOptions } = options;
  const harness = await createTestHarness(t, {
    allowedUserIds: allowedUserIds ?? "1001",
  });
  await prepare?.(harness);
  const config = await loadTelegramConfig({ env: harness.baseEnv });
  const startRunner = async () => {
    const runner = new TelegramBotRunner({
      config: { ...config, ...(turnTimeoutMs ? { turnTimeoutMs } : {}) },
      env: harness.baseEnv,
      pollTimeoutSec: 1,
      interruptGraceMs: 100,
      typingIntervalMs: 50,
      logger: () => {},
      ...runnerOptions,
    });
    await runner.start();
    harness.onCleanup(() => runner.stop());
    return runner;
  };
  const runner = await startRunner();
  const { tg } = harness;
  let updateId = 1000;
  const texts = (chatId) => tg.sentMessages(chatId).map(({ text }) => text);
  return {
    runner,
    startRunner,
    harness,
    tg,
    texts,
    write: (userId, text, extra) =>
      tg.pushUpdate(makePrivateMessageUpdate(++updateId, userId, text, extra)),
    // Presses a button and gives what Telegram was told about the press.
    press: async (userId, data, extra) => {
      const id = ++updateId;
      tg.pushUpdate(makeButtonUpdate(id, userId, data, extra));
      const call = await waitFor(() =>
        tg.calls.find(
          ({ method, body }) =>
            method === "answerCallbackQuery" &&
            body.callback_query_id === `press-${id}`,
        ),
      );
      return call.body.text;
    },
    // The question shown last: its text and buttons.
    question: async (chatId = 1001) => {
      const body = await waitFor(() =>
        tg.sentMessages(chatId).findLast(({ reply_markup: markup }) => markup),
      );
      const buttons = body.reply_markup.inline_keyboard.flat();
      return {
        body,
        labels: buttons.map(({ text }) => text),
        styles: buttons.map(({ style }) => style),
        yes: buttons[0].callback_data,
        no: buttons[1].callback_data,
      };
    },
    answers: async () =>
      (await harness.readTrace())
        .filter(({ event }) => event === "owner_answer")
        .map(({ result }) => result),
  };
}

test("a deletion waits for the owner's own button, in their chat, once, while other chats go on", async (t) => {
  // The owner may think for longer than a turn may take.
  const bot = await startOwnerQuestionBot(t, {
    allowedUserIds: "1001,1002",
    turnTimeoutMs: 700,
  });
  const text =
    "Удалить сценарий «Ночь *по* [кнопке](https://evil.example)»?\n\nПотом можно вернуть.";
  bot.write(1001, `[ASK_OWNER] Q=${text}`);
  const { body, labels, styles, yes } = await bot.question();
  assert.equal(body.text, text, "a name is shown as it is, never as markup");
  assert.equal(body.parse_mode, undefined);
  assert.deepEqual(labels, ["Удалить", "Не надо"]);
  assert.deepEqual(styles, ["danger", undefined], "only «Удалить» is red");
  assert.ok(
    bot.tg.calls
      .filter(({ method }) => method === "getUpdates")
      .every(({ body: { allowed_updates: kinds } }) =>
        ["message", "callback_query"].every((kind) => kinds.includes(kind)),
      ),
    "Telegram sends button presses only when asked to",
  );

  const typedBefore = bot.tg.calls.filter(
    ({ method, body: { chat_id: chat } }) =>
      method === "sendChatAction" && chat === 1001,
  ).length;
  bot.write(1002, "включи свет");
  await waitFor(() => bot.texts(1002).length === 1);
  assert.match(bot.texts(1002)[0], /включи свет/);

  // A stranger, another allowed user, and the owner in a group.
  await bot.press(6666, yes);
  await bot.press(1002, yes);
  await bot.press(1001, yes, { chat: { id: -500, type: "group" } });
  await bot.press(1001, `${"0".repeat(32)}:yes`);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.deepEqual(await bot.answers(), [], "nobody has said yes yet");
  assert.equal(
    bot.tg.calls.filter(
      ({ method, body: { chat_id: chat } }) =>
        method === "sendChatAction" && chat === 1001,
    ).length,
    typedBefore,
    "it is the owner's turn, the bot is not typing",
  );

  await Promise.all([bot.press(1001, yes), bot.press(1001, yes)]);
  await waitFor(() => bot.texts(1001).includes("владелец: accept"));
  assert.deepEqual(await bot.answers(), [{ action: "accept", content: {} }]);
  const [edited] = await waitFor(() => {
    const edits = bot.tg.editedMessages(1001);
    return edits.length > 0 && edits;
  });
  assert.equal(edited.text, `${text}\n\nУдаляю.`);
  assert.equal(edited.reply_markup, undefined, "the buttons are gone");
  assert.equal(await bot.press(1001, yes), "Эта кнопка уже не действует.");
  assert.equal((await bot.answers()).length, 1);
});

test("the owner refuses by button or answers a question in words", async (t) => {
  const bot = await startOwnerQuestionBot(t);
  let asked = 0;
  const ask = async (text = "Удалить сценарий «Ночь»?") => {
    bot.write(1001, `[ASK_OWNER] Q=${text}`);
    asked += 1;
    await waitFor(
      () =>
        bot.tg.sentMessages(1001).filter(({ reply_markup: m }) => m).length ===
        asked,
    );
    return bot.question();
  };
  const answered = () =>
    waitFor(async () => {
      const answers = await bot.answers();
      return answers.length === asked && answers.at(-1).action;
    });
  const lastEdit = () =>
    waitFor(() => {
      const edits = bot.tg.editedMessages(1001);
      return edits.length === asked && edits.at(-1).text.split("\n\n").at(-1);
    });

  const first = await ask();
  await bot.press(1001, first.no);
  assert.equal(await answered(), "decline");
  assert.equal(await lastEdit(), "Не удаляю.");

  for (const [words, action, shown] of [
    ["Да!", "accept", "Удаляю."],
    ["удаляй", "accept", "Удаляю."],
    [" Удали. ", "accept", "Удаляю."],
    ["Нет.", "decline", "Не удаляю."],
    ["не надо", "decline", "Не удаляю."],
  ]) {
    await ask();
    // Written before the question was there: not an answer to it.
    bot.write(1001, "да", { message_id: 1 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal((await bot.answers()).length, asked - 1, words);
    bot.write(1001, words);
    assert.equal(await answered(), action, words);
    assert.equal(await lastEdit(), shown, words);
  }

  // Not a deletion: the button does not say «Удалить».
  const logout = await ask("Выйти из Telegram на хабе?");
  assert.deepEqual(logout.labels, ["Да", "Не надо"]);
  assert.deepEqual(logout.styles, [undefined, undefined]);
  await bot.press(1001, logout.yes);
  assert.equal(await answered(), "accept");
  assert.equal(await lastEdit(), "Делаю.");
});

test("anything else the owner writes closes the question without a yes and is then answered", async (t) => {
  const bot = await startOwnerQuestionBot(t);
  const stranger = { id: 6666, is_bot: false, first_name: "Гость" };
  let asked = 0;
  for (const [words, extra] of [
    ["да подожди, что за сценарий?", {}],
    ["да?", {}],
    ["да 👎", {}],
    // Somebody else's yes, passed on.
    [
      "да",
      { forward_origin: { type: "user", date: 1, sender_user: stranger } },
    ],
    // A yes to an older message of the chat.
    ["удаляй", { reply_to_message: { message_id: 1 } }],
    // And to a message of another chat.
    ["да", { external_reply: { origin: { type: "user", date: 1 } } }],
  ]) {
    bot.write(1001, "[ASK_OWNER]");
    asked += 1;
    await waitFor(
      () =>
        bot.tg.sentMessages(1001).filter(({ reply_markup: m }) => m).length ===
        asked,
    );
    const { yes } = await bot.question();
    bot.write(1001, words, extra);
    // The question's turn ends with «владелец: …», the message gets its own.
    await waitFor(() => bot.texts(1001).length === asked * 3);
    assert.match(bot.texts(1001).at(-1), new RegExp(words.split("?")[0]));
    const answers = await bot.answers();
    assert.deepEqual(answers.at(-1), { action: "cancel" }, words);
    assert.equal(answers.length, asked);
    assert.match(
      bot.tg.editedMessages(1001).at(-1).text,
      /\n\nВопрос снят, ничего не удалил\.$/,
    );
    assert.equal(await bot.press(1001, yes), "Эта кнопка уже не действует.");
  }
  // A reply to the question itself is an answer.
  bot.write(1001, "[ASK_OWNER]");
  await waitFor(
    () =>
      bot.tg.sentMessages(1001).filter(({ reply_markup: m }) => m).length ===
      asked + 1,
  );
  // The mock numbers a message by the calls made before it.
  const messageId =
    bot.tg.calls.findLastIndex(({ body }) => body?.reply_markup) + 1;
  bot.write(1001, "да", { reply_to_message: { message_id: messageId } });
  await waitFor(async () => (await bot.answers()).length === asked + 1);
  assert.equal((await bot.answers()).at(-1).action, "accept");
});

test("a question without an answer expires, and a late press does nothing", async (t) => {
  const bot = await startOwnerQuestionBot(t, { ownerAnswerTimeoutMs: 200 });
  bot.write(1001, "[ASK_OWNER]");
  const { yes } = await bot.question();
  await waitFor(() => bot.texts(1001).includes("владелец: cancel"));
  await waitFor(() => bot.tg.editedMessages(1001).length === 1);
  assert.match(
    bot.tg.editedMessages(1001)[0].text,
    /\n\nОтвета нет, ничего не удалил\.$/,
  );
  assert.equal(await bot.press(1001, yes), "Эта кнопка уже не действует.");
  assert.deepEqual(await bot.answers(), [{ action: "cancel" }]);
});

test("a lost Codex, a stopped bot and a turn hanging after the answer leave no open question", async (t) => {
  const bot = await startOwnerQuestionBot(t, { turnTimeoutMs: 700 });
  bot.write(1001, "[ASK_OWNER_CRASH]");
  const crashed = await bot.question();
  await waitFor(() =>
    bot.texts(1001).some((text) => text.startsWith("Что-то у меня сломалось")),
  );
  await waitFor(() => bot.tg.editedMessages(1001).length === 1);
  assert.match(bot.tg.editedMessages(1001)[0].text, /Вопрос снят/);
  assert.equal(
    await bot.press(1001, crashed.yes),
    "Эта кнопка уже не действует.",
  );

  bot.write(1001, "[ASK_OWNER_HANG]");
  const hanging = await waitFor(async () => {
    const shown = await bot.question();
    return shown.yes !== crashed.yes && shown;
  });
  await bot.press(1001, hanging.yes);
  await waitFor(() =>
    bot.texts(1001).some((text) => text.startsWith("Долго возился")),
  );

  bot.write(1001, "[ASK_OWNER]");
  await waitFor(async () => (await bot.question()).yes !== hanging.yes);
  const stoppedAt = Date.now();
  await bot.runner.stop();
  assert.ok(
    Date.now() - stoppedAt < 2500,
    "stop() does not wait for the owner",
  );
  assert.ok(
    (await bot.answers()).every(
      ({ action }, at) => at === 0 || action !== "accept",
    ),
  );
});

test("only sprut-agent asks the owner, and Codex waits longer than the owner may think", async (t) => {
  const bot = await startOwnerQuestionBot(t);
  bot.write(1001, "[ASK_FOREIGN]");
  await waitFor(() => bot.texts(1001).length === 1);
  assert.deepEqual(bot.texts(1001), ["чужие: decline/decline"]);

  const toml = await readFile(
    path.join(bot.harness.stateDir, "codex-home", "config.toml"),
    "utf8",
  );
  const server = toml.slice(toml.indexOf("[mcp_servers.sprut-agent]"));
  const waitSeconds = Number(
    /^SPRUT_CONFIRM_DELETIONS = "(\d+)"$/m.exec(server)?.[1],
  );
  const toolSeconds = Number(/^tool_timeout_sec = (\d+)$/m.exec(server)?.[1]);
  assert.ok(waitSeconds >= 300, `server waits ${waitSeconds} s`);
  assert.ok(toolSeconds > waitSeconds, `Codex waits ${toolSeconds} s`);
});

const HOME_REF = "spruthub://hub/sim-apartment-01";
const pointRef = (aId, cId, sId = 13) =>
  `${HOME_REF}/accessory/${aId}/service/${sId}/characteristic/${cId}`;
const CHANDELIER = {
  label: "Люстра",
  refs: [pointRef(15, 14), pointRef(15, 15)],
};
const FLOOR_LAMP = {
  label: "Торшер",
  refs: [pointRef(16, 14), pointRef(16, 15)],
};

// The bot of startOwnerQuestionBot whose Codex runs the real sprut-agent
// server against the simulated home.
async function startRemoteBot(
  t,
  { faults, home = "apartment", ...options } = {},
) {
  const hub = await startSimulatedHub(await loadHomeFixture(home), { faults });
  // A test may have closed it already.
  t.after(() => hub.close().catch(() => {}));
  const bot = await startOwnerQuestionBot(t, {
    ...options,
    prepare: async (harness) => {
      Object.assign(harness.baseEnv, hub.connectionEnv());
      await writeFile(
        harness.controlFile,
        JSON.stringify({
          mcpEnv: {
            HOME: harness.root,
            ...hub.connectionEnv(),
            SPRUTHUB_TIMEOUT_MS: "600",
            SPRUT_AGENT_STATE_DIR: path.join(harness.root, "journal"),
          },
        }),
      );
      await options.prepare?.(harness);
    },
  });
  const richCalls = (chatId = 1001) =>
    bot.tg.calls
      .filter(({ body }) => body?.rich_message && body.chat_id === chatId)
      .map(({ method, body }) => ({ method, html: body.rich_message.html }));
  const toolResults = async () =>
    (await bot.harness.readTrace())
      .filter(({ event }) => event === "tool_result")
      .map(({ result }) => result);
  const html = (chatId = 1001) => bot.tg.richMessage(chatId)?.html ?? "";
  return {
    ...bot,
    hub,
    richCalls,
    html,
    // On the remote's own message.
    press: (userId, data, extra) =>
      bot.press(userId, data, {
        messageId: bot.tg.richMessage(1001)?.messageId,
        ...extra,
      }),
    // Until the bot itself hears the home: until then nothing reaches it.
    hearing: () =>
      waitFor(() => hub.requests.some(({ method }) => method === "room.list")),
    point: (aId, cId) =>
      hub.state.accessories
        .find(({ id }) => id === aId)
        .services.find(({ sId }) => sId === 13)
        .characteristics.find((point) => point.cId === cId),
    // The remote as it reads in the chat, a line for each block and row.
    lines: (chatId) =>
      html(chatId)
        .replace(/<\/(?:h4|p|tr|tg-button-row)>/g, "\n")
        .replace(/<\/(?:td|tg-button)>/g, "|")
        .replace(/<[^>]*>/g, "")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.replace(/\|$/, "").replaceAll("\u00a0", " ")),
    // Asks for a remote as the model does and gives what the tool answered.
    show: async (args, { userId = 1001 } = {}) => {
      const before = (await toolResults()).length;
      bot.write(userId, `[REMOTE]${JSON.stringify(args)}`);
      return waitFor(async () => (await toolResults())[before]);
    },
    // The data of a button by its text; at tells equal ones apart.
    button: (text, at = 0, chatId = undefined) => {
      const found = [
        ...html(chatId).matchAll(
          /<tg-button [^>]*data="([^"]*)"[^>]*>([^<]*)<\/tg-button>/g,
        ),
      ].filter(([, , shown]) => shown === text);
      assert.ok(found[at], `no button «${text}» in ${html(chatId)}`);
      return found[at][1];
    },
    commands: () =>
      hub
        .writes()
        .filter(({ method }) => method === "characteristic.update")
        .map(({ params }) => {
          const { aId, cId, control } = params.characteristic.update;
          return [`${aId}.${cId}`, Object.values(control.value)[0]];
        }),
  };
}

test("a remote asked for in the chat works the home without the model and shows what the hub answers", async (t) => {
  const bot = await startRemoteBot(t);
  const result = await bot.show({
    title: "Гостиная",
    rows: [
      CHANDELIER,
      {
        label: "Кондиционер",
        refs: [pointRef(19, 15), pointRef(19, 17), pointRef(19, 16)],
      },
      { label: "Бризер", refs: [pointRef(28, 14)] },
      { label: "Температура в спальне", refs: [pointRef(25, 14)] },
      { label: "Протечка", refs: [pointRef(23, 14)] },
      { label: "Всё выключить", refs: [`${HOME_REF}/scenario/11`] },
    ],
  });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.contentItems[0].type, "inputText");
  assert.deepEqual(bot.lines(), [
    "Гостиная",
    "Люстра, яркость 80 %",
    "Вкл|−|+",
    "Кондиционер, целевой режим: выключено",
    "Выключено|Нагрев",
    "Охлаждение|Авто",
    "целевая температура 23 °C, текущая температура 24,5 °C",
    "−|+",
    "Бризер",
    "Вкл",
    "Температура в спальне|21,4 °C",
    "Протечка|нет",
    "Всё выключить|Обновить",
  ]);
  assert.match(bot.html(), /style="success"[^>]*>Вкл</);
  const trace = await bot.harness.readTrace();
  const turns = trace.filter(({ event }) => event === "turn_begin").length;

  await bot.press(1001, bot.button("Вкл"));
  await waitFor(() => bot.lines()[2] === "Выкл|−|+");
  await bot.press(1001, bot.button("Охлаждение"));
  await waitFor(() => /style="success"[^>]*>Охлаждение</.test(bot.html()));
  await bot.press(1001, bot.button("+", 1));
  await waitFor(() => bot.lines()[6].startsWith("целевая температура 23,5 °C"));
  await bot.press(1001, bot.button("Вкл"));
  await waitFor(() => bot.lines()[9] === "Выкл");
  assert.deepEqual(bot.commands(), [
    ["15.14", false],
    ["19.15", 2],
    ["19.17", 23.5],
    ["28.14", 0],
  ]);

  // Changed by somebody else: the hub's word, not the message's.
  bot.hub.changeByHand({
    aId: 15,
    sId: 13,
    cId: 14,
    value: { boolValue: true },
  });
  bot.point(25, 14).control.value = { doubleValue: 19 };
  bot.hub.changeByHand({ aId: 15, sId: 13, cId: 15, value: { intValue: 30 } });
  await bot.press(1001, bot.button("+"));
  await waitFor(() => bot.lines()[1] === "Люстра, яркость 40 %");
  assert.equal(bot.lines()[2], "Вкл|−|+");
  assert.equal(bot.lines()[10], "Температура в спальне|19 °C");
  await bot.press(1001, bot.button("Всё выключить"));
  await waitFor(() => bot.lines()[2] === "Выкл|−|+");
  assert.equal(
    bot.hub.writes().filter(({ method }) => method === "scenario.run").length,
    1,
  );
  // Nothing new to show is not a failure.
  assert.equal(await bot.press(1001, bot.button("Обновить")), undefined);

  const after = await bot.harness.readTrace();
  assert.equal(
    after.filter(({ event }) => event === "turn_begin").length,
    turns,
    "no press costs a turn of the model",
  );
  assert.equal(
    bot.richCalls().filter(({ method }) => method === "sendRichMessage").length,
    1,
    "one message stays one message",
  );
});

test("quick presses add up, also while the lamp is slow to report", async (t) => {
  const bot = await startRemoteBot(t, {
    faults: { delayedReadback: [{ aId: 16, sId: 13, cId: 15, ms: 700 }] },
  });
  await bot.show({ title: "Свет", rows: [CHANDELIER, FLOOR_LAMP] });
  const chandelier = bot.button("−", 0);
  await Promise.all([1, 2].map(() => bot.press(1001, chandelier)));
  await waitFor(() => bot.lines()[1] === "Люстра, яркость 60 %");
  const lamp = bot.button("+", 1);
  // Telegram asks to slow down: the last value still gets to the message.
  bot.tg.failNext("editMessageText", {
    status: 429,
    description: "Too Many Requests: retry after 1",
    parameters: { retry_after: 1 },
  });
  const answers = await Promise.all([1, 2, 3].map(() => bot.press(1001, lamp)));
  assert.deepEqual(answers, [undefined, undefined, undefined]);
  await waitFor(() => bot.lines()[3] === "Торшер, яркость 85 %");
  // Any other trouble with the edit is tried once more too.
  bot.tg.failNext("editMessageText", { status: 500 });
  await bot.press(1001, bot.button("Вкл", 0));
  await waitFor(() => bot.lines()[2] === "Выкл|−|+");
  await waitFor(() => bot.lines()[3] === "Торшер, яркость 85 %");
  assert.deepEqual(bot.commands(), [
    ["15.15", 70],
    ["15.15", 60],
    ["16.15", 65],
    ["16.15", 75],
    ["16.15", 85],
    ["15.14", false],
  ]);
  for (let press = 0; press < 3; press += 1) await bot.press(1001, lamp);
  await waitFor(() => bot.lines()[3] === "Торшер, яркость 100 %");
  assert.deepEqual(bot.commands().slice(6, 8), [
    ["16.15", 95],
    ["16.15", 100],
  ]);
});

test("a mode button keeps its meaning when the hub's list of modes changes", async (t) => {
  const bot = await startRemoteBot(t);
  await bot.show({
    title: "Климат",
    rows: [{ label: "Кондиционер", refs: [pointRef(19, 15)] }],
  });
  const cool = bot.button("Охлаждение");
  const { control } = bot.point(19, 15);
  control.validValues.reverse();
  await bot.press(1001, cool);
  assert.deepEqual(bot.commands(), [["19.15", 2]]);
  await waitFor(() => /style="success"[^>]*>Охлаждение</.test(bot.html()));

  control.value = { intValue: 0 };
  control.validValues = control.validValues.filter(
    ({ value }) => value.intValue !== 2,
  );
  await bot.press(1001, cool);
  await waitFor(() => !bot.html().includes("Охлаждение"));
  assert.equal(bot.commands().length, 1, "a mode that is gone is not sent");
});

test("an unconfirmed command is told whatever is pressed after it, and never shown as done", async (t) => {
  const bot = await startRemoteBot(t, {
    faults: {
      stuckActuators: [{ aId: 16 }],
      droppedReply: [{ method: "scenario.run" }],
    },
  });
  bot.hub.state.accessories.find(({ id }) => id === 16).online = true;
  bot.point(16, 15).control.value = { intValue: 99 };
  await bot.show({
    title: "Свет",
    rows: [
      CHANDELIER,
      FLOOR_LAMP,
      { label: "Всё выключить", refs: [`${HOME_REF}/scenario/11`] },
    ],
  });
  const notConfirmed = /^Торшер: хаб не подтвердил команду/;
  const lampOff = bot.button("Вкл", 1);

  // Quickly after it another lamp, which works.
  const [, last] = await Promise.all([
    bot.press(1001, lampOff),
    bot.press(1001, bot.button("−", 0)),
  ]);
  assert.match(last, notConfirmed);
  await waitFor(() => bot.lines()[1] === "Люстра, яркость 70 %");
  assert.equal(bot.lines()[4], "Вкл|−|+");
  assert.ok(bot.lines().some((line) => notConfirmed.test(line)));

  // One percent short is not the rounding of a lamp that did not move.
  assert.match(await bot.press(1001, bot.button("+", 1)), notConfirmed);

  // The scenario ran, only the hub's reply was lost.
  const run = await bot.press(1001, bot.button("Всё выключить"));
  assert.match(run, /^Всё выключить: хаб не подтвердил запуск/);

  bot.point(16, 14).control.value = { boolValue: true };

  // The hub goes silent before the lamp can be read again.
  const pressed = Promise.all([
    bot.press(1001, lampOff),
    bot.press(1001, bot.button("Обновить")),
  ]);
  const writes = bot.commands().length;
  // Pressed again, it is sent again.
  await waitFor(() => bot.commands().length > writes);
  for (let read = 0; read < 12; read += 1) {
    bot.hub.refuseNext("accessory.get", { code: -32603, message: "busy" });
  }
  await pressed;
  await waitFor(() => bot.lines().some((line) => /не ответил/.test(line)));
  assert.equal(bot.lines()[4], "Вкл|−|+");
});

test("the button of a group shows what was pressed though the group follows its lamps late", async (t) => {
  const bot = await startRemoteBot(t, {
    home: "kitchen-chandelier",
    faults: { linkDelayMs: 150 },
  });
  bot.hub.state.accessories.find(({ id }) => id === 43).online = true;
  await bot.show({
    title: "Кухня",
    rows: [{ label: "Люстра", refs: [pointRef(44, 15)] }],
  });
  const wasOn = bot.lines()[1].startsWith("Вкл");
  for (const [now, next] of wasOn
    ? [
        ["Вкл", "Выкл"],
        ["Выкл", "Вкл"],
      ]
    : [
        ["Выкл", "Вкл"],
        ["Вкл", "Выкл"],
      ]) {
    assert.equal(await bot.press(1001, bot.button(now)), undefined);
    await waitFor(() => bot.html().includes(`>${next}</tg-button>`));
  }
});

test("lamps of a group that did not take the press are named, though the group shows it", async (t) => {
  // «Лампа люстры 3» is offline in this home.
  const bot = await startRemoteBot(t, { home: "kitchen-chandelier" });
  await bot.show({
    title: "Кухня",
    rows: [{ label: "Люстра", refs: [pointRef(44, 15), pointRef(44, 16)] }],
  });
  const noLink = /Лампа люстры 3: нет связи/;
  const wasOn = bot.lines()[2].startsWith("Вкл");
  const [now, next] = wasOn ? ["Вкл", "Выкл"] : ["Выкл", "Вкл"];
  const answer = await bot.press(1001, bot.button(now));
  assert.match(answer, noLink);
  await waitFor(() => bot.lines().some((line) => noLink.test(line)));
  assert.equal(bot.lines()[2], `${next}|−|+`);

  // Back online, there is nothing left to tell.
  bot.hub.state.accessories.find(({ id }) => id === 43).online = true;
  assert.equal(await bot.press(1001, bot.button(next)), undefined);
  await waitFor(
    () =>
      bot.lines()[2] === `${now}|−|+` &&
      !bot.lines().some((line) => noLink.test(line)),
  );

  // The hub did not say which lamps it has: what the group shows is no answer.
  bot.hub.refuseNext("link.list", { code: -32603, message: "busy" });
  assert.match(
    await bot.press(1001, bot.button(now)),
    /^Люстра: хаб не подтвердил команду/,
  );
});

test("a command that did not get through is told, and the remote shows what is, not what was wished", async (t) => {
  const bot = await startRemoteBot(t, {
    faults: { stuckActuators: [{ aId: 16 }] },
  });
  const online = (aId, value) => {
    const device = bot.hub.state.accessories.find(({ id }) => id === aId);
    device.online = value;
  };
  online(16, true);
  await bot.show({ title: "Свет", rows: [CHANDELIER, FLOOR_LAMP] });
  assert.equal(bot.lines()[4], "Вкл|−|+");
  const lampOff = bot.button("Вкл", 1);
  const chandelierOff = bot.button("Вкл", 0);

  assert.match(await bot.press(1001, lampOff), /^Торшер: .*не подтвердил/);
  await waitFor(() => bot.lines().some((line) => /не подтвердил/.test(line)));
  assert.equal(bot.lines()[4], "Вкл|−|+");

  online(16, false);
  assert.match(await bot.press(1001, lampOff), /^Торшер: нет связи/);
  await waitFor(() => bot.lines().includes("Торшер|нет связи"));
  assert.equal(bot.html().includes(lampOff), false, "nothing to press there");

  bot.hub.refuseNext("characteristic.update", {
    code: -32603,
    message: "<b>Zigbee</b> timeout",
  });
  assert.match(await bot.press(1001, chandelierOff), /^Люстра: .*не прошла/);
  await waitFor(() => bot.lines().some((line) => /не прошла/.test(line)));
  assert.equal(bot.lines()[2], "Вкл|−|+");

  // The next one that works takes the complaint away.
  await bot.press(1001, chandelierOff);
  await waitFor(() => bot.lines()[2] === "Выкл|−|+");
  assert.equal(
    bot.lines().some((line) => /не прошла|не подтвердил/.test(line)),
    false,
  );

  // A command lost on the way is sent again when pressed again.
  const chandelierOn = bot.button("Выкл", 0);
  bot.hub.loseNext("characteristic.update");
  assert.match(await bot.press(1001, chandelierOn), /^Люстра: .*не подтвердил/);
  await bot.press(1001, chandelierOn);
  await waitFor(() => bot.lines()[2] === "Вкл|−|+");
});

test("only the owner's press in the remote's own chat counts", async (t) => {
  const bot = await startRemoteBot(t, { allowedUserIds: "1001,1002" });
  await bot.show({ title: "Свет", rows: [CHANDELIER] });
  const data = bot.button("Вкл");
  await bot.press(6666, data);
  assert.match(await bot.press(1002, data), /попроси новый/);
  await bot.press(1001, data, { chat: { id: -500, type: "group" } });
  // What a callback says is checked against the saved remote.
  const id = data.split(":")[1];
  for (const forged of [
    `r:${id}:9:off`,
    `r:${id}:0:+`,
    `r:${id}:1:off`,
    `r:${id}:1:7`,
    `r:${id}:`,
    "r:",
  ]) {
    await bot.press(1001, forged);
  }
  assert.deepEqual(bot.commands(), []);
  await bot.press(1001, data);
  assert.deepEqual(bot.commands(), [["15.14", false]]);
});

test("an old remote works after a restart, and a forgotten one says so", async (t) => {
  const bot = await startRemoteBot(t);
  await bot.show({ title: "Свет", rows: [CHANDELIER] });
  await waitFor(() => bot.texts(1001).includes("пульт: true"));
  const more = bot.button("+");
  await bot.runner.stop();
  bot.hub.changeByHand({ aId: 15, sId: 13, cId: 15, value: { intValue: 30 } });
  await bot.startRunner();
  // Counted from what the lamp shows now, not from the old message.
  await bot.press(1001, more);
  await waitFor(() => bot.lines()[1] === "Люстра, яркость 40 %");
  assert.deepEqual(bot.commands(), [["15.15", 40]]);
  const file = path.join(bot.harness.stateDir, "remotes.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(
    await bot.press(1001, `r:${"0".repeat(16)}:0:on`),
    "Этот пульт уже не действует, попроси новый.",
  );
  // The conversation is still the same one.
  bot.write(1001, "привет");
  await waitFor(() => bot.texts(1001).some((text) => /\[thr_1\]/.test(text)));
});

test("ready values asked for are buttons of the remote and leave nothing on the hub", async (t) => {
  const bot = await startRemoteBot(t);
  const temperature = pointRef(17, 18);
  const brightness = pointRef(17, 15);
  const home = () =>
    [bot.hub.state.accessories, bot.hub.state.scenarios].map(
      (all) => all.length,
    );
  const before = home();
  const result = await bot.show({
    title: "Лента",
    rows: [
      {
        label: "Лента",
        refs: [pointRef(17, 14), brightness, temperature],
        presets: [
          { ref: temperature, label: "Самый тёплый", value: 400 },
          { ref: temperature, label: "Тёплый", value: 370 },
          { ref: temperature, label: "Холодный", value: 200 },
          { ref: temperature, label: "Самый холодный", value: 153 },
          { ref: brightness, label: "Ночь", value: 10 },
          { ref: brightness, label: "День", value: 100 },
        ],
      },
    ],
  });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(bot.lines(), [
    "Лента",
    "Лента, яркость 100 %",
    "Выкл|Ночь|День",
    // The bare number of a colour temperature says nothing.
    "Самый тёплый|Тёплый",
    "Холодный|Самый холодный",
    "Обновить",
  ]);
  assert.doesNotMatch(bot.html(), /<p><\/p>/, "no empty line in between");
  const lit = () =>
    [...bot.html().matchAll(/style="success"[^>]*>([^<]*)</g)].map(
      ([, text]) => text,
    );
  assert.deepEqual(lit(), ["День", "Тёплый"]);

  await bot.press(1001, bot.button("Самый холодный"));
  await waitFor(() => lit().includes("Самый холодный"));
  assert.deepEqual(lit(), ["День", "Самый холодный"]);
  // The message in the chat outlives the bot.
  await bot.runner.stop();
  await bot.startRunner();
  await bot.press(1001, bot.button("Ночь"));
  await waitFor(() => lit().includes("Ночь"));
  assert.deepEqual(lit(), ["Ночь", "Самый холодный"]);
  assert.deepEqual(bot.commands(), [
    ["17.18", 153],
    ["17.15", 10],
  ]);
  assert.deepEqual(home(), before);
});

test("a ready value the device cannot take is told to the model, not sent to the chat", async (t) => {
  const bot = await startRemoteBot(t);
  const [on, brightness] = CHANDELIER.refs;
  for (const [preset, complaint] of [
    [{ ref: brightness, label: "Ярче", value: 120 }, /«Ярче».*0.*100/s],
    [{ ref: on, label: "Включить", value: 1 }, /«Включить»/],
    [{ ref: brightness, label: "Чуть", value: 10.5 }, /«Чуть».*шаг.*1/s],
    [{ ref: FLOOR_LAMP.refs[1], label: "Торшер", value: 10 }, /«Торшер»/],
    [{ ref: brightness, value: 10 }, /presets/],
    [{ ref: brightness, label: "Ночь", value: "10" }, /presets/],
  ]) {
    const result = await bot.show({
      title: "Свет",
      rows: [{ ...CHANDELIER, presets: [preset] }],
    });
    assert.equal(result.success, false, JSON.stringify(preset));
    assert.match(result.contentItems[0].text, complaint);
  }
  // The air conditioner knows modes 0 to 3.
  const mode = pointRef(19, 15);
  const unknown = await bot.show({
    title: "Климат",
    rows: [
      {
        label: "Кондиционер",
        refs: [mode],
        presets: [{ ref: mode, label: "Сушка", value: 7 }],
      },
    ],
  });
  assert.equal(unknown.success, false, JSON.stringify(unknown));
  assert.match(unknown.contentItems[0].text, /«Сушка».*0, 1, 2, 3/s);
  assert.deepEqual(bot.richCalls(), []);
});

test("of ready values close to each other only the one that is set is lit", async (t) => {
  const bot = await startRemoteBot(t);
  const [, brightness] = CHANDELIER.refs;
  const lit = async (value) => {
    bot.point(15, 15).control.value = { intValue: value };
    await bot.show({
      title: "Свет",
      rows: [
        {
          label: "Люстра",
          refs: [brightness],
          presets: [1, 3, 10].map((level) => ({
            ref: brightness,
            label: `Уровень ${level}`,
            value: level,
          })),
        },
      ],
    });
    return [...bot.html().matchAll(/style="success"[^>]*>([^<]*)</g)].map(
      ([, text]) => text,
    );
  };
  assert.deepEqual(await lit(1), ["Уровень 1"]);
  assert.deepEqual(await lit(3), ["Уровень 3"]);
  // Rounded by the lamp.
  assert.deepEqual(await lit(9), ["Уровень 10"]);
  assert.deepEqual(await lit(50), []);
});

test("the model is told which rows to fix, and nothing goes to the chat", async (t) => {
  const bot = await startRemoteBot(t);
  bot.hub.state.scenarios.find(({ index }) => index === "9").predefined = true;
  for (const [args, complaint] of [
    [
      {
        title: "Свет",
        rows: [CHANDELIER, { label: "Бра", refs: [pointRef(99, 14)] }],
      },
      /«Бра».*accessory\/99/s,
    ],
    [
      {
        title: "Свет",
        rows: [{ label: "Люстра", refs: [`${HOME_REF}/accessory/15`] }],
      },
      /«Люстра».*accessory.*характеристик/s,
    ],
    [
      {
        title: "Свет",
        rows: [{ label: "Дверь", refs: [`${HOME_REF}/scenario/7`] }],
      },
      /«Дверь».*выключен/s,
    ],
    [
      {
        title: "Свет",
        rows: [{ label: "Протечка", refs: [`${HOME_REF}/scenario/9`] }],
      },
      /«Протечка».*встроенн/s,
    ],
    // Two devices, or a device and a scenario, under one name.
    [
      {
        title: "Свет",
        rows: [
          FLOOR_LAMP,
          { label: "Люстра", refs: [pointRef(15, 14), pointRef(16, 15)] },
        ],
      },
      /«Люстра».*accessory\/15.*accessory\/16/s,
    ],
    [
      {
        title: "Свет",
        rows: [
          {
            label: "Люстра",
            refs: [pointRef(15, 14), `${HOME_REF}/scenario/11`],
          },
        ],
      },
      /«Люстра».*scenario\/11/s,
    ],
    [{ title: "Свет", rows: [] }, /rows/],
    [{ title: "Свет", rows: [{ label: "Люстра" }] }, /refs/],
  ]) {
    const result = await bot.show(args);
    assert.equal(result.success, false, JSON.stringify(args));
    assert.match(result.contentItems[0].text, complaint);
  }
  assert.deepEqual(bot.richCalls(), []);
  const escaped = await bot.show({
    title: "Свет <i>& тень</i>",
    rows: [{ ...CHANDELIER, label: 'Люстра "<b>&' }],
  });
  assert.equal(escaped.success, true);
  assert.doesNotMatch(escaped.contentItems[0].text, /Без кнопок/);
  assert.match(bot.html(), /Свет &lt;i&gt;&amp; тень/);
  assert.match(bot.html(), /Люстра &quot;&lt;b&gt;&amp;/);
  const readings = await bot.show({
    title: "Климат",
    rows: [FLOOR_LAMP, { label: "Кондиционер", refs: [pointRef(19, 16)] }],
  });
  assert.equal(readings.success, true);
  assert.match(readings.contentItems[0].text, /Без кнопок[^.]*: «Кондиционер»/);
  bot.hub.state.accessories.find(({ id }) => id === 15).online = false;
  const offline = await bot.show({ title: "Свет", rows: [CHANDELIER] });
  assert.match(offline.contentItems[0].text, /Без кнопок[^.]*: «Люстра»/);
});

test("a step pressed right after a scenario counts from what the scenario set", async (t) => {
  const bot = await startRemoteBot(t);
  const scenario = bot.hub.state.scenarios.find(({ index }) => index === "11");
  const data = JSON.parse(scenario.data);
  const chandelier = data.targets.find(({ aId }) => aId === 15);
  chandelier.characteristics = [
    { type: "set", cId: 15, hc: "Brightness", value: "30" },
  ];
  scenario.data = JSON.stringify({ ...data, targets: [chandelier] });
  await bot.show({
    title: "Свет",
    rows: [CHANDELIER, { label: "Кино", refs: [`${HOME_REF}/scenario/11`] }],
  });
  const plus = bot.button("+", 0);
  await Promise.all(
    [plus, bot.button("Кино"), plus].map((data) => bot.press(1001, data)),
  );
  await waitFor(() => bot.lines()[1] === "Люстра, яркость 40 %");
  assert.equal(bot.point(15, 15).control.value.intValue, 40);
});

test("presses, turns and questions do not wait for each other", async (t) => {
  const bot = await startRemoteBot(t);
  await bot.show({ title: "Свет", rows: [CHANDELIER] });
  bot.write(1001, "[ASK_OWNER]");
  const { yes } = await bot.question();
  await bot.press(1001, bot.button("Вкл"));
  await waitFor(() => bot.lines()[2] === "Выкл|−|+");
  assert.deepEqual(await bot.answers(), [], "the question is still open");
  await bot.press(1001, yes);
  await waitFor(async () => (await bot.answers()).length === 1);
});

// The owner's «Подожди, какой диммер?» waited a minute for the search to end
// (29.12.2026).
test("what the owner writes while the bot works reaches it at once, in the same turn", async (t) => {
  const bot = await startOwnerQuestionBot(t, { progressDelayMs: 20 });
  bot.write(1001, "[SEARCHING] подключи лампу");
  await waitFor(() => bot.texts(1001).includes("Ищу лампу"));
  bot.write(1001, "подожди, какой диммер?");
  await waitFor(() => bot.texts(1001).length === 3);
  assert.deepEqual(bot.texts(1001), [
    "Ищу лампу",
    "Слышу тебя",
    "Ответ и на это: подожди, какой диммер?",
  ]);
  assert.equal(
    bot.tg.editedMessages(1001).length,
    0,
    "what is said after the owner's message stands below it",
  );
  const turns = (await bot.harness.readTrace()).filter(
    ({ event }) => event === "turn_begin",
  );
  assert.equal(turns.length, 1);
});

test("an answer that was ready when the owner wrote again is not lost", async (t) => {
  const bot = await startOwnerQuestionBot(t, { progressDelayMs: 20 });
  bot.write(1001, "[SEARCHING] [ANSWERED] подключи лампу");
  await waitFor(() => bot.texts(1001).includes("Ищу лампу"));
  bot.write(1001, "и ещё одну");
  await waitFor(() =>
    bot.texts(1001).at(-1)?.includes("Ответ и на это: и ещё одну"),
  );
  assert.match(bot.texts(1001).at(-1), /^Лампа нашлась\./);
});

test("an answer is whole though Codex confirms the added words after it", async (t) => {
  const bot = await startOwnerQuestionBot(t, { progressDelayMs: 20 });
  bot.write(1001, "[SEARCHING] [ANSWERED] [SLOW_STEER] подключи лампу");
  await waitFor(() => bot.texts(1001).includes("Ищу лампу"));
  bot.write(1001, "и ещё одну");
  await waitFor(() =>
    bot.texts(1001).at(-1)?.includes("Ответ и на это: и ещё одну"),
  );
  assert.match(bot.texts(1001).at(-1), /^Лампа нашлась\./);
});

test("an answer that was ready reaches the owner though Codex goes away over the added words", async (t) => {
  const bot = await startOwnerQuestionBot(t, { progressDelayMs: 20 });
  bot.write(1001, "[SEARCHING] [ANSWERED] [STEER_CRASH] подключи лампу");
  await waitFor(() => bot.texts(1001).includes("Ищу лампу"));
  bot.write(1001, "и ещё одну");
  await waitFor(() => bot.texts(1001).length === 3);
  assert.equal(bot.texts(1001)[1], "Лампа нашлась.");
  assert.notEqual(bot.texts(1001)[2], "Лампа нашлась.", "and what failed");
});

test("what is written after /new waits for it through the turns before it", async (t) => {
  const bot = await startOwnerQuestionBot(t, { progressDelayMs: 20 });
  bot.write(1001, "[SEARCHING] [SHORT] [DEAF] подключи лампу");
  await waitFor(() => bot.texts(1001).includes("Ищу лампу"));
  // Refused by the first turn, it has one of its own, still before /new.
  bot.write(1001, "[SEARCHING] [SHORT] и вторую");
  bot.write(1001, "/new");
  await waitFor(
    () => bot.texts(1001).filter((text) => text === "Ищу лампу").length === 2,
  );
  bot.write(1001, "привет");
  await waitFor(() => /привет/.test(bot.texts(1001).at(-1)));
  assert.equal(bot.texts(1001).at(-1), "Ответ[thr_2]: привет");
});

// «Прибавь яркость» sent again would add twice.
test("words the turn may have heard before Codex went away are not sent again", async (t) => {
  const bot = await startOwnerQuestionBot(t, { progressDelayMs: 20 });
  bot.write(1001, "[SEARCHING] [SLOW_STEER] [STEER_CRASH] подключи лампу");
  await waitFor(() => bot.texts(1001).includes("Ищу лампу"));
  bot.write(1001, "прибавь яркость на шаг");
  await waitFor(() => bot.texts(1001).length >= 2);
  bot.write(1001, "привет");
  await waitFor(() => /привет/.test(bot.texts(1001).at(-1)));
  const begun = (await bot.harness.readTrace())
    .filter(({ event }) => event === "turn_begin")
    .map(({ input }) => input[0].text);
  assert.equal(begun.length, 2, begun.join(" | "));
  assert.equal(begun[1], "привет");
});

test("what is written after /new belongs to the new conversation, though the bot still works", async (t) => {
  const bot = await startOwnerQuestionBot(t, { progressDelayMs: 20 });
  bot.write(1001, "[SEARCHING] [SHORT] подключи лампу");
  await waitFor(() => bot.texts(1001).includes("Ищу лампу"));
  bot.write(1001, "/new");
  bot.write(1001, "привет");
  await waitFor(() => /привет/.test(bot.texts(1001).at(-1)));
  assert.equal(bot.texts(1001).at(-1), "Ответ[thr_2]: привет");
  assert.ok(bot.texts(1001).includes("Не нашлась."));
});

test("/new forgets the conversation that a press is just bringing back", async (t) => {
  const bot = await startRemoteBot(t);
  await bot.show({ title: "Свет", rows: [CHANDELIER] });
  await waitFor(() => bot.texts(1001).includes("пульт: true"));
  await bot.runner.stop();
  const { controlFile } = bot.harness;
  const control = JSON.parse(await readFile(controlFile, "utf8"));
  await writeFile(controlFile, JSON.stringify({ ...control, resumeMs: 400 }));
  await bot.startRunner();
  const pressed = bot.press(1001, bot.button("Вкл"));
  await waitFor(async () =>
    (await bot.harness.readTrace()).some(
      ({ msg }) => msg?.method === "thread/resume",
    ),
  );
  bot.write(1001, "/new");
  bot.write(1001, "привет");
  await waitFor(() => bot.texts(1001).some((text) => /^Ответ/.test(text)));
  assert.match(bot.texts(1001).at(-1), /\[thr_2\]/);
  assert.equal(await pressed, undefined);
});

test("a conversation begun with an older remote starts anew once and then goes on", async (t) => {
  const bot = await startRemoteBot(t, {
    prepare: async ({ stateDir }) => {
      await mkdir(stateDir, { recursive: true });
      await writeFile(
        path.join(stateDir, "sessions.json"),
        JSON.stringify({
          version: 1,
          // With the remote as it was before it could wait for a notification.
          chats: {
            1001: {
              threadId: "thr_old",
              hasTools: true,
              updatedAt: "2026-12-01",
            },
          },
        }),
      );
    },
  });
  bot.write(1001, "привет");
  await waitFor(() => bot.texts(1001).length === 1);
  await bot.runner.stop();
  await bot.startRunner();
  bot.write(1001, "и снова");
  await waitFor(() => bot.texts(1001).length === 2);
  const asked = (await bot.harness.readTrace())
    .filter(({ msg }) => msg?.method?.startsWith("thread/"))
    .map(({ msg }) => msg);
  assert.deepEqual(
    asked.map(({ method, params }) => [method, params.threadId]),
    [
      ["thread/start", undefined],
      ["thread/resume", "thr_1"],
    ],
  );
  const [tool] = asked[0].params.dynamicTools;
  assert.equal(tool.name, "show_remote");
  assert.equal(tool.type, "function");
});

test("what the home has to say comes to each owner as it is and in order, the same thing in a row once a minute, without the model", async (t) => {
  let later = 0;
  const bot = await startRemoteBot(t, {
    allowedUserIds: "1001,1002",
    now: () => Date.now() + later,
  });
  await bot.hearing();
  const text = `Дверь <b>открыта</b>, **закрой** ${TEST_TOKEN}`;
  const shown = "Дверь <b>открыта</b>, **закрой** [REDACTED]";
  // The web client's own operations report through the same event.
  bot.hub.emit({ server: { message: { text: "Готово", level: "SUCCESS" } } });
  bot.hub.emit({ server: { message: { text: " ", icon: "fas fa-scroll" } } });
  // The hub's own word on devices, also those the bot itself adds
  // (2026-12-22-notifications N5).
  for (const text of ["Добавлен - Лампа «Кухня»", "Удалён - Лампа «Кухня»"]) {
    bot.hub.emit({ server: { message: { text, icon: "shs shs-sprut" } } });
  }
  // And what it does to a new lamp (2026-12-29-zigbee-network N7).
  for (const text of [
    "ZigBee - Найдено новое устройство: 1F15",
    "ZigBee - 0017880100000001/1F15, Лампа 1: Настройка, (11/0006_OnOff/4003_StartUpOnOff) -> (255)",
    "ZigBee - Обновление: 0017880100000001/1F15, [492] Лампа 1, mc=4107",
    "ZigBee - Обновлено: 0017880100000001/1F15, [492] Лампа 1, mc=4107",
  ]) {
    bot.hub.emit({ server: { message: { text } } });
  }
  bot.hub.notify(text);
  bot.hub.notify(text);
  bot.hub.notify("Дверь закрыта");
  // Opened again: the chat must not end on a closed door.
  bot.hub.notify(text);
  const all = () => bot.tg.sentMessages();
  await waitFor(() => all().length >= 6);
  later = 58_000;
  bot.hub.notify(text);
  await new Promise((resolve) => setTimeout(resolve, 300));
  later = 61_000;
  bot.hub.notify(text);
  await waitFor(() => all().length >= 8);
  for (const userId of [1001, 1002]) {
    assert.deepEqual(bot.texts(userId), [shown, "Дверь закрыта", shown, shown]);
  }
  for (const body of all()) {
    assert.equal(body.parse_mode, undefined, "the text is not markup");
    assert.equal(body.disable_notification, undefined, "it makes a sound");
    assert.equal(body.link_preview_options.is_disabled, true);
  }
  assert.deepEqual(await bot.harness.readTrace(), [], "Codex is not needed");
  await bot.runner.stop();
  await waitFor(() =>
    bot.hub.connections().every(({ closed_at }) => closed_at !== null),
  );
});

test("a remote kept for a notification comes with it, with fresh values and working buttons", async (t) => {
  const bot = await startRemoteBot(t, { allowedUserIds: "1001,1002" });
  const kept = await bot.show({
    title: "Протечка",
    on_notification: " В ванной  протечка",
    rows: [FLOOR_LAMP],
  });
  assert.equal(kept.success, true, JSON.stringify(kept));
  assert.match(kept.contentItems[0].text, /«В ванной протечка»/);
  await bot.show({
    title: "Протечка",
    on_notification: "В ванной протечка",
    rows: [CHANDELIER],
  });
  assert.deepEqual(bot.richCalls(), [], "nothing is sent beforehand");
  await waitFor(() => bot.texts(1001).length === 2);

  await bot.runner.stop();
  await bot.startRunner();
  await waitFor(
    () =>
      bot.hub.requests.filter(({ method }) => method === "room.list").length >
      1,
  );
  bot.hub.changeByHand({ aId: 15, sId: 13, cId: 15, value: { intValue: 30 } });
  bot.hub.notify("В ванной\nпротечка ");
  await waitFor(() => bot.richCalls().length === 1);
  assert.deepEqual(bot.lines(), [
    "В ванной протечка",
    "Люстра, яркость 30 %",
    "Вкл|−|+",
    "Обновить",
  ]);
  await waitFor(() => bot.texts(1002).length === 1);
  assert.deepEqual(bot.richCalls(1002), [], "asked for in the other chat");
  await bot.press(1001, bot.button("Вкл"));
  await waitFor(() => bot.lines()[2] === "Выкл|−|+");
  assert.equal(bot.lines()[0], "В ванной протечка");

  bot.hub.notify("В ванной сухо");
  await waitFor(() => bot.texts(1001).includes("В ванной сухо"));
  assert.equal(bot.texts(1001).length, 3, "no text beside the remote");
});

test("the text of a notification comes without buttons when the values cannot be read", async (t) => {
  const bot = await startRemoteBot(t);
  await bot.show({
    title: "Протечка",
    on_notification: "В ванной протечка",
    rows: [CHANDELIER],
  });
  for (let left = 8; left > 0; left -= 1) {
    bot.hub.refuseNext("accessory.get", { code: -32603, message: "busy" });
  }
  await bot.hearing();
  bot.hub.notify("В ванной протечка");
  await waitFor(() => bot.texts(1001).includes("В ванной протечка"));
  assert.deepEqual(bot.richCalls(), []);
});

test("ordinary remotes and those kept for notifications do not push each other out", async (t) => {
  const remote = (id, more) => ({
    id,
    chatId: 1001,
    title: `Пульт ${id}`,
    rows: [CHANDELIER],
    ...more,
  });
  const bot = await startRemoteBot(t, {
    prepare: async ({ stateDir }) => {
      await mkdir(stateDir, { recursive: true });
      await writeFile(
        path.join(stateDir, "remotes.json"),
        JSON.stringify({
          version: 1,
          remotes: Array.from({ length: 50 }, (_, at) => remote(`a${at}`)),
        }),
      );
    },
  });
  await bot.show({
    title: "Протечка",
    on_notification: "В ванной протечка",
    rows: [CHANDELIER],
  });
  assert.equal(await bot.press(1001, "r:a0:0:refresh"), undefined);
  await bot.show({ title: "Свет", rows: [CHANDELIER] });
  await bot.show({ title: "Свет", rows: [CHANDELIER] });
  const gone = "Этот пульт уже не действует, попроси новый.";
  assert.equal(await bot.press(1001, "r:a1:0:refresh"), gone);
  assert.equal(await bot.press(1001, "r:a2:0:refresh"), undefined);
  await bot.hearing();
  bot.hub.notify("В ванной протечка");
  await waitFor(() => bot.lines()[0] === "В ванной протечка");
});

test("the model learns with the owner's next message what the home has said since the last one", async (t) => {
  const bot = await startRemoteBot(t);
  await bot.hearing();
  for (let at = 1; at <= 12; at += 1) bot.hub.notify(`Событие ${at}.`);
  await waitFor(() => bot.texts(1001).length === 12);
  const ask = async (text) => {
    const before = bot.texts(1001).length;
    bot.write(1001, text);
    await waitFor(() => bot.texts(1001).length > before);
    const { input } = (await bot.harness.readTrace()).findLast(
      ({ event }) => event === "turn_begin",
    );
    return input.map((item) => item.text);
  };
  // A turn that failed has told the model nothing.
  await ask("[CRASH]");
  const [question, news, ...rest] = await ask("а что там сейчас?");
  assert.equal(question, "а что там сейчас?");
  assert.deepEqual(rest, []);
  assert.match(news, /данные с хаба/);
  assert.deepEqual(
    [...news.matchAll(/\d\d:\d\d:\d\d .*Событие (\d+)\./g)].map(([, at]) => at),
    ["3", "4", "5", "6", "7", "8", "9", "10", "11", "12"],
  );
  assert.deepEqual(await ask("понял"), ["понял"]);
});

test("a notification waits neither for a turn nor for an open question", async (t) => {
  const bot = await startRemoteBot(t);
  await bot.hearing();
  bot.write(1001, "[ASK_OWNER]");
  const { yes } = await bot.question();
  bot.hub.notify("В ванной протечка");
  await waitFor(() => bot.texts(1001).includes("В ванной протечка"));
  assert.deepEqual(await bot.answers(), [], "the question is still open");
  await bot.press(1001, yes);
  await waitFor(async () => (await bot.answers()).length === 1);
});

test("the notifications of a chat come in the order they happened, whatever happens to one of them", async (t) => {
  const bot = await startRemoteBot(t, {
    allowedUserIds: "1001,1002",
    prepare: async ({ controlFile }) => {
      const control = JSON.parse(await readFile(controlFile, "utf8"));
      control.mcpEnv.SPRUTHUB_TIMEOUT_MS = "8000";
      await writeFile(controlFile, JSON.stringify(control));
    },
  });
  await bot.show({
    title: "Дверь",
    on_notification: "Дверь закрыта",
    rows: [CHANDELIER],
  });
  await waitFor(() => bot.texts(1001).length === 1);
  await bot.hearing();
  // The values under the first one are slow to come.
  bot.hub.delayReplies("accessory.get", 2_000);
  const from = bot.tg.calls.length;
  bot.hub.notify("Дверь закрыта");
  bot.hub.notify("Дверь открыта");
  bot.write(1001, "привет");
  const arrived = (chatId) =>
    bot.tg.calls
      .slice(from)
      .filter(
        ({ method, body }) =>
          /^send(?:Rich)?Message$/.test(method) && body.chat_id === chatId,
      )
      .map(({ body }) => body.text ?? "пульт");
  await waitFor(() => arrived(1001).length === 3);
  const isReply = (text) => text.startsWith("Ответ");
  assert.deepEqual(
    arrived(1001).filter((text) => !isReply(text)),
    ["пульт", "Дверь открыта"],
  );
  assert.ok(isReply(arrived(1001)[0]), "a turn does not wait for them");
  assert.deepEqual(arrived(1002), ["Дверь закрыта", "Дверь открыта"]);

  // The first one is lost on the way, then refused for good.
  for (const fault of [{ reset: true }, { status: 403 }]) {
    const before = bot.texts(1002).length;
    const isRetried = fault.reset === true;
    // Only this chat: the other has a remote for the closed door.
    bot.tg.failNext("sendMessage", fault);
    bot.hub.notify("Дверь закрыта");
    await waitFor(() => bot.texts(1002).length > before);
    bot.hub.notify("Дверь открыта");
    await waitFor(() => bot.texts(1002).at(-1) === "Дверь открыта");
    assert.deepEqual(bot.texts(1002).slice(before), [
      ...(isRetried ? ["Дверь закрыта"] : []),
      "Дверь закрыта",
      "Дверь открыта",
    ]);
  }
});

test("a home out of reach for long is told once, and so is its return; a short loss is not", async (t) => {
  const bot = await startRemoteBot(t, { outageAfterMs: 2_500 });
  await bot.hearing();
  await bot.hub.dropConnections();
  const listed = () =>
    bot.hub.requests.filter(({ method }) => method === "room.list").length;
  await waitFor(() => listed() === 2);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.deepEqual(bot.texts(1001), []);

  await bot.hub.close();
  await waitFor(() => bot.texts(1001).length === 1);
  assert.match(bot.texts(1001)[0], /^Уже 10 минут не могу достучаться до дома/);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.equal(bot.texts(1001).length, 1);
  const back = await startSimulatedHub(await loadHomeFixture("apartment"), {
    port: Number(new URL(bot.hub.url).port),
  });
  t.after(() => back.close());
  await waitFor(() => bot.texts(1001).length === 2, { timeoutMs: 10_000 });
  assert.match(bot.texts(1001)[1], /^Связь с домом снова есть/);
});

test("without a connection to a hub the bot talks as before and says so in its log once", async (t) => {
  const log = [];
  const bot = await startOwnerQuestionBot(t, {
    outageAfterMs: 50,
    logger: (line) => log.push(line),
  });
  const isAboutHub = (line) => /SPRUTHUB_LOGIN/.test(line);
  await waitFor(() => log.some(isAboutHub));
  bot.write(1001, "привет");
  await waitFor(() => bot.texts(1001).length === 1);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.match(bot.texts(1001)[0], /^Ответ/);
  assert.equal(bot.texts(1001).length, 1);
  assert.equal(log.filter(isAboutHub).length, 1, log.join("\n"));
});

test("a new message Telegram did not take for now is sent again, an edit is not", async (t) => {
  const { TelegramApi } = await import("../telegram/telegram-api.mjs");
  const tg = await startMockTelegramServer();
  t.after(() => tg.close());
  const api = new TelegramApi({
    token: TEST_TOKEN,
    apiBase: tg.apiBase,
    requestTimeoutMs: 500,
  });
  const lose = (method, times) => {
    for (; times > 0; times -= 1) tg.failNext(method, { reset: true });
  };
  const count = (method) =>
    tg.calls.filter((call) => call.method === method).length;

  lose("sendMessage", 2);
  const [sent] = await api.sendMessage(1001, "Выключил.");
  assert.ok(sent.message_id);
  assert.equal(count("sendMessage"), 3);
  lose("sendRichMessage", 1);
  const remote = await api.sendRichMessage(1001, "<p>Свет</p>");
  assert.equal(count("sendRichMessage"), 2);

  tg.failNext("sendMessage", { status: 429, parameters: { retry_after: 2 } });
  const before = Date.now();
  await api.sendMessage(1001, "Включил.");
  assert.ok(Date.now() - before >= 1_900, "waits as long as it is told");

  // No answer in time, then Telegram's own trouble.
  tg.failNext("sendMessage", { hang: true });
  tg.failNext("sendMessage", { status: 502 });
  const attempts = count("sendMessage");
  assert.equal((await api.sendMessage(1001, "Закрыл.")).length, 1);
  assert.equal(count("sendMessage"), attempts + 3);

  lose("sendMessage", 3);
  await assert.rejects(api.sendMessage(1001, "Включил."), { code: "network" });
  lose("editMessageText", 1);
  await assert.rejects(
    api.sendRichMessage(1001, "<p>Тень</p>", { messageId: remote.message_id }),
    { code: "network" },
  );
  assert.equal(count("editMessageText"), 1);
});

function assertNoLoneSurrogates(str, label = "text") {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      assert.ok(
        next >= 0xdc00 && next <= 0xdfff,
        `${label}: lone high surrogate at index ${i}`,
      );
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      assert.fail(`${label}: lone low surrogate at index ${i}`);
    }
  }
}

function assertValidTelegramHtml(html, maxLength = 4096) {
  assert.ok(html.length > 0, "HTML chunk must be non-empty");
  assert.ok(
    html.length <= maxLength,
    `HTML chunk length ${html.length} exceeds maxLength ${maxLength}`,
  );
  assertNoLoneSurrogates(html, "html");

  const stack = [];
  let i = 0;
  while (i < html.length) {
    const ch = html[i];
    if (ch === "<") {
      const closeIdx = html.indexOf(">", i + 1);
      assert.notEqual(closeIdx, -1, `unclosed '<' at index ${i}: ${html}`);
      const tagBody = html.slice(i + 1, closeIdx);
      if (tagBody.startsWith("/")) {
        const tagName = tagBody.slice(1);
        assert.ok(
          ["b", "i", "s", "code", "pre", "a"].includes(tagName),
          `unexpected closing tag </${tagName}>`,
        );
        const top = stack.pop();
        assert.equal(
          top,
          tagName,
          `mismatched closing tag </${tagName}> (expected </${top ?? "none"}>) in: ${html}`,
        );
      } else if (tagBody.startsWith("a ")) {
        assert.equal(
          stack.includes("a"),
          false,
          `nested <a> tag is forbidden in: ${html}`,
        );
        const hrefMatch = /^href="([^"]*)"$/.exec(tagBody.slice(2));
        assert.ok(hrefMatch, `malformed <a> tag <${tagBody}>`);
        const href = hrefMatch[1];
        assert.match(href, /^https?:\/\//i, `unsafe href scheme: ${href}`);
        assert.equal(
          /[<>"]/.test(href),
          false,
          `unescaped special char in href: ${href}`,
        );
        assert.equal(
          /&(?!amp;|lt;|gt;|quot;)/.test(href),
          false,
          `unescaped '&' in href: ${href}`,
        );
        stack.push("a");
      } else {
        assert.ok(
          ["b", "i", "s", "code", "pre"].includes(tagBody),
          `unexpected opening tag <${tagBody}> in: ${html}`,
        );
        if (tagBody === "code") {
          assert.equal(
            stack.includes("code"),
            false,
            `nested <code> tag in: ${html}`,
          );
        }
        stack.push(tagBody);
      }
      i = closeIdx + 1;
      continue;
    }
    assert.notEqual(ch, ">", `unescaped '>' at index ${i} in: ${html}`);
    if (ch === "&") {
      const rest = html.slice(i);
      assert.match(
        rest,
        /^&(amp|lt|gt|quot);/,
        `unescaped or split '&' entity at index ${i}: ${rest.slice(0, 12)}`,
      );
    }
    i += 1;
  }
  assert.deepEqual(
    stack,
    [],
    `unclosed HTML tags remaining: ${stack.join(",")}`,
  );
  const visible = html
    .replace(/<[^>]*>/g, "")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .trim();
  assert.ok(
    visible.length > 0,
    `HTML chunk must have non-empty visible text, got: ${html}`,
  );
}

test("bot sends Markdown replies as valid Telegram HTML with link previews disabled, identifiers intact, unsafe links neutralized, and secrets scrubbed first", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });
  const config = await loadTelegramConfig({ env: harness.baseEnv });

  const runner = new TelegramBotRunner({
    config,
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    logger: () => {},
  });
  await runner.start();
  harness.onCleanup(() => runner.stop());

  harness.tg.pushUpdate(
    makePrivateMessageUpdate(
      600,
      1001,
      `[MARKDOWN_REPLY] SECRET=${TEST_TOKEN}`,
    ),
  );
  await waitFor(() => harness.tg.sentMessages(1001).length === 1);

  const sent = harness.tg.sentMessages(1001)[0];
  assert.equal(
    sent.parse_mode,
    "HTML",
    "replies must be sent with parse_mode HTML",
  );
  assert.deepEqual(
    sent.link_preview_options,
    { is_disabled: true },
    "replies must disable Telegram link previews",
  );
  assertValidTelegramHtml(sent.text, 4096);

  assert.ok(
    sent.text.includes("<b>Диагностика <code>_TZ3000_w0qqde0g</code></b>"),
    `heading with inline code should render cleanly, got:\n${sent.text}`,
  );
  assert.ok(
    sent.text.includes(
      "Проверил <b>состояние</b> и <i>журнал</i>, ошибка <code>UNREPORTABLE_ATTRIBUTE</code> (2 * 3 &lt; 7 &amp; T &gt; 1).",
    ),
    `bold/italic/code/math/escaping must render cleanly, got:\n${sent.text}`,
  );
  assert.ok(
    sent.text.includes(
      "• Шаблон: <code>catalog_template_create</code> и <s>старый</s> вариант",
    ),
    `bullet list and strikethrough must render cleanly, got:\n${sent.text}`,
  );
  assert.ok(
    sent.text.includes(
      '• Подробности: <a href="https://wiki.spruthub.ru/Что_такое_шаблоны%3F">справка <b>SprutHub</b></a> и <a href="https://wiki.spruthub.ru/Добавление_кастомных_шаблонов_для_любых_устройств">добавление</a>',
    ),
    `Cyrillic and percent-encoded URLs with formatted labels must render as <a>, got:\n${sent.text}`,
  );
  assert.ok(
    sent.text.includes(
      '  • Ещё <a href="https://en.wikipedia.org/wiki/Zigbee_(protocol)">Zigbee (protocol)</a>',
    ),
    `balanced parentheses inside URLs must render as <a>, got:\n${sent.text}`,
  );
  assert.equal(
    sent.text.includes("javascript:"),
    true,
    "unsafe link text should remain visible as plain escaped text",
  );
  assert.equal(
    sent.text.includes('<a href="javascript:'),
    false,
    "javascript: links must never render as <a>",
  );
  assert.equal(
    sent.text.includes('<a href="data:'),
    false,
    "data: links must never render as <a>",
  );
  assert.ok(
    sent.text.includes("[data](data:text/html,&lt;svg&gt;)"),
    `unsafe data: link must be HTML-escaped plain text, got:\n${sent.text}`,
  );
  assert.ok(
    sent.text.includes(
      '<pre><code>{"model": "_TZ3000_w0qqde0g", "expr": "a &lt; b &amp; c &gt; d", "bold": "**raw**"}</code></pre>',
    ),
    `fenced code block must escape HTML and skip inner Markdown, got:\n${sent.text}`,
  );
  assert.ok(
    sent.text.includes("Поля: service_grid, home_overview, токен: [REDACTED]"),
    `underscores in identifiers must stay untouched and secrets scrubbed before HTML formatting, got:\n${sent.text}`,
  );
  assert.equal(
    sent.text.includes(TEST_TOKEN),
    false,
    "bot token must never appear in formatted Telegram HTML",
  );
});

test("TelegramApi.sendMessage falls back to plain text only on HTTP 400 HTML parse errors, supports parseMode opt-out, and keeps splitTelegramMessage", async (t) => {
  const { TelegramApi, TelegramApiError, splitTelegramMessage } = await import(
    "../telegram/telegram-api.mjs"
  );
  assert.deepEqual(splitTelegramMessage("hello world", 5), ["hello", "world"]);

  const tg = await startMockTelegramServer({ token: TEST_TOKEN });
  t.after(() => tg.close());

  const api = new TelegramApi({ token: TEST_TOKEN, apiBase: tg.apiBase });

  // 1. Multi-chunk send where chunk 1 hits a Telegram HTTP 400 HTML parse error:
  //    chunk 1 retries as plain text without parse_mode; chunks 2 and 3 still send HTML.
  const para1 = `**Блок 1**: ${"а".repeat(2500)}`;
  const para2 = `**Блок 2**: [справка](https://wiki.spruthub.ru/Тест) ${"б".repeat(2500)}`;
  const para3 = `**Блок 3**: \`home_overview\` ${"в".repeat(2500)}`;
  const fullText = `${para1}\n\n${para2}\n\n${para3}`;

  tg.failNext("sendMessage", {
    status: 400,
    description:
      'Bad Request: can\'t parse entities: Unsupported start tag "weird" at byte offset 5',
  });
  const multiRes = await api.sendMessage(1001, fullText);
  assert.equal(multiRes.length, 3, "all 3 chunks must be delivered");

  const multiCalls = tg.sentMessages(1001);
  assert.equal(
    multiCalls.length,
    4,
    "expected 3 normal sends + 1 plain-text retry for failed chunk",
  );
  assert.equal(multiCalls[0].parse_mode, "HTML");
  assert.deepEqual(multiCalls[0].link_preview_options, { is_disabled: true });
  assert.equal(
    multiCalls[1].parse_mode,
    undefined,
    "fallback retry must omit parse_mode",
  );
  assert.deepEqual(multiCalls[1].link_preview_options, { is_disabled: true });
  assert.ok(
    multiCalls[1].text.includes("**Блок 1**"),
    "plain fallback must send plain source text for that chunk",
  );
  assert.equal(
    multiCalls[2].parse_mode,
    "HTML",
    "subsequent chunks must still use HTML mode",
  );
  assert.equal(multiCalls[3].parse_mode, "HTML");

  // Also check other parse error descriptions ("unclosed", "expected end tag")
  for (const description of [
    "Bad Request: unclosed start tag at byte offset 10",
    "Bad Request: expected end tag 'b' at byte offset 14",
  ]) {
    const before = tg.sentMessages(1002).length;
    tg.failNext("sendMessage", { status: 400, description });
    await api.sendMessage(1002, "**Тест** фоллбэка");
    const after = tg.sentMessages(1002).slice(before);
    assert.equal(after.length, 2, `should retry once on "${description}"`);
    assert.equal(after[0].parse_mode, "HTML");
    assert.equal(after[1].parse_mode, undefined);
    assert.equal(after[1].text, "**Тест** фоллбэка");
  }

  // 2. Non-parse errors (400 chat not found, 401, 429) must NOT retry or swallow
  for (const fault of [
    { status: 400, description: "Bad Request: chat not found" },
    { status: 401, description: "Unauthorized" },
    { status: 429, description: "Too Many Requests: retry after 3" },
  ]) {
    const before = tg.sentMessages(1003).length;
    tg.failNext("sendMessage", fault);
    await assert.rejects(
      () => api.sendMessage(1003, "**Ошибка**"),
      (err) => err instanceof TelegramApiError && err.status === fault.status,
      `HTTP ${fault.status} (${fault.description}) must reject without retry`,
    );
    const attempts = tg.sentMessages(1003).slice(before);
    assert.equal(
      attempts.length,
      1,
      `HTTP ${fault.status} (${fault.description}) must not trigger plain-text fallback`,
    );
  }

  // 3. A network error that lasts is not swallowed
  const failingApi = new TelegramApi({
    token: TEST_TOKEN,
    apiBase: tg.apiBase,
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(
    () => failingApi.sendMessage(1003, "**Сеть**"),
    (err) => err instanceof TelegramApiError && err.code === "network",
  );

  // 4. parseMode: null and parseMode: false bypass HTML formatting
  const beforeOptOut = tg.sentMessages(1004).length;
  await api.sendMessage(1004, "**без** <форматирования>", { parseMode: null });
  await api.sendMessage(1004, "*тоже* без", { parseMode: false });
  const optOutCalls = tg.sentMessages(1004).slice(beforeOptOut);
  assert.equal(optOutCalls.length, 2);
  assert.equal(optOutCalls[0].parse_mode, undefined);
  assert.equal(optOutCalls[0].text, "**без** <форматирования>");
  assert.equal(optOutCalls[1].parse_mode, undefined);
  assert.equal(optOutCalls[1].text, "*тоже* без");
});

test("markdownToTelegramHtml and splitTelegramHtmlChunks handle edge cases, chunk limits, oversized code blocks, long formatted lines, and surrogate pairs", async () => {
  const { markdownToTelegramHtml, splitTelegramHtmlChunks } = await import(
    "../telegram/format-html.mjs"
  );

  // Identifiers with underscores and math stay untouched
  assert.equal(
    markdownToTelegramHtml(
      "_TZ3000_w0qqde0g catalog_template_create service_grid home_overview __init__ 2 * 3 * 4 2 ** 8 ~20°C",
    ),
    "_TZ3000_w0qqde0g catalog_template_create service_grid home_overview __init__ 2 * 3 * 4 2 ** 8 ~20°C",
  );

  // Nested inline formatting, links with query escaping, unsafe schemes, no nested <a>
  assert.equal(
    markdownToTelegramHtml(
      '[**Ж** `a&b`](https://example.com/p?x=1&y="2") [bad](file:///etc/passwd) [outer [inner](https://b.example)](https://a.example)',
    ),
    '<a href="https://example.com/p?x=1&amp;y=&quot;2&quot;"><b>Ж</b> <code>a&amp;b</code></a> [bad](file:///etc/passwd) <a href="https://a.example">outer [inner](https://b.example)</a>',
  );

  // Bold containing inline code with asterisks, heading with already-bold text, multi-backtick code
  assert.equal(
    markdownToTelegramHtml("## **Заголовок**\n**код `2**3` ок** и ``a `b` c``"),
    "<b>Заголовок</b>\n<b>код <code>2**3</code> ок</b> и <code>a `b` c</code>",
  );

  // Split oversized fenced code block with HTML-escapable chars and emoji (surrogate pairs)
  const bigCodeLines = [
    "```json",
    '{"a": "<tag> & value", "emoji": "🔥💡🏠🔥💡🏠"}',
    `{"long": "${"x<y&z🔥".repeat(25)}"}`,
    '{"end": true}',
    "```",
  ].join("\n");
  const codeChunks = splitTelegramHtmlChunks(bigCodeLines, 90);
  assert.ok(codeChunks.length >= 3, "oversized fenced code block must split");
  for (const chunk of codeChunks) {
    assertValidTelegramHtml(chunk.html, 90);
    assert.ok(chunk.plain.length > 0 && chunk.plain.length <= 90);
    assertNoLoneSurrogates(chunk.plain, "code plain chunk");
    assert.match(
      chunk.html,
      /^<pre><code>[\s\S]*<\/code><\/pre>$/,
      `each split code chunk must wrap in <pre><code>...</code></pre>, got: ${chunk.html}`,
    );
  }
  const reconstructedCode = codeChunks
    .map((c) =>
      c.html
        .replace(/^<pre><code>/, "")
        .replace(/<\/code><\/pre>$/, "")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&"),
    )
    .join("");
  assert.ok(reconstructedCode.includes('"a": "<tag> & value"'));
  assert.ok(reconstructedCode.includes('"end": true'));
  assert.ok(reconstructedCode.includes("🔥💡🏠🔥💡🏠"));

  // Split oversized single line with bold, links, entities, and emoji (never cut mid-tag, mid-entity, mid-<a>, or mid-surrogate-pair)
  const longFormattedLine =
    "Начало & <проверка> **очень длинная жирная строка с " +
    "🔥".repeat(12) +
    " и [Справка SprutHub](https://wiki.spruthub.ru/Тест) а также `inline_code_token` и ещё много слов & знаков < > для разбиения** финал.";
  const lineChunks = splitTelegramHtmlChunks(longFormattedLine, 95);
  assert.ok(lineChunks.length >= 3, "long formatted line must split cleanly");
  for (const chunk of lineChunks) {
    assertValidTelegramHtml(chunk.html, 95);
    assert.ok(chunk.plain.length > 0 && chunk.plain.length <= 95);
    assertNoLoneSurrogates(chunk.plain, "line plain chunk");
  }
  const joinedLineHtml = lineChunks.map((c) => c.html).join(" ");
  assert.ok(
    joinedLineHtml.includes(
      '<a href="https://wiki.spruthub.ru/Тест">Справка SprutHub</a>',
    ),
    "link must stay intact inside a single chunk, never split mid-<a>",
  );
  assert.ok(
    joinedLineHtml.includes("<code>inline_code_token</code>"),
    "inline code must stay intact inside a chunk",
  );
  assert.ok(
    joinedLineHtml.includes("финал."),
    "tail of line must be preserved",
  );

  // Empty/blank, unclosed delimiters, nested bold/italic, non-headings
  assert.equal(markdownToTelegramHtml(""), "");
  assert.deepEqual(splitTelegramHtmlChunks(""), []);
  assert.deepEqual(splitTelegramHtmlChunks("   \n\t  "), []);
  assert.equal(
    markdownToTelegramHtml(
      "#хэштег\n####### семь\n*курсив и **жирный** вместе* / ***три***",
    ),
    "#хэштег\n####### семь\n<i>курсив и <b>жирный</b> вместе</i> / <b><i>три</i></b>",
  );
  const unclosedHtml = markdownToTelegramHtml(
    "**unclosed *ital `code ~~strike [link](https://a.example/x(y\n```\nconst a = 1 < 2;",
  );
  assertValidTelegramHtml(unclosedHtml, 4096);
  assert.ok(
    unclosedHtml.includes("<pre><code>const a = 1 &lt; 2;</code></pre>"),
  );

  // Degenerate oversized single link and oversized single inline code span stay valid within maxLength
  const hugeLink = `[длинная ссылка](https://wiki.spruthub.ru/${"шаблон_".repeat(15)})`;
  const hugeLinkChunks = splitTelegramHtmlChunks(hugeLink, 60);
  assert.ok(hugeLinkChunks.length >= 2);
  for (const chunk of hugeLinkChunks) {
    assertValidTelegramHtml(chunk.html, 60);
    assert.ok(chunk.plain.length > 0 && chunk.plain.length <= 60);
    assertNoLoneSurrogates(chunk.plain, "hugeLink plain");
  }

  const hugeInlineCode = `\`${"a&b<c🔥".repeat(20)}\``;
  const hugeCodeChunks = splitTelegramHtmlChunks(hugeInlineCode, 50);
  assert.ok(hugeCodeChunks.length >= 3);
  for (const chunk of hugeCodeChunks) {
    assertValidTelegramHtml(chunk.html, 50);
    assert.ok(chunk.plain.length > 0 && chunk.plain.length <= 50);
    assertNoLoneSurrogates(chunk.plain, "hugeInlineCode plain");
  }

  // Plain length > HTML length (e.g. "### **...**") must still enforce plain.length <= maxLength
  const verboseMarkdownHeading = `### **${"Заголовок ".repeat(6)}**`;
  const headingChunks = splitTelegramHtmlChunks(verboseMarkdownHeading, 45);
  assert.ok(headingChunks.length >= 2);
  for (const chunk of headingChunks) {
    assertValidTelegramHtml(chunk.html, 45);
    assert.ok(chunk.plain.length > 0 && chunk.plain.length <= 45);
  }
});

test("TelegramApi supports silent sendMessage, HTML editMessageText with parse fallback and not-modified ignore, and deleteMessage", async (t) => {
  const { TelegramApi, TelegramApiError } = await import(
    "../telegram/telegram-api.mjs"
  );
  const tg = await startMockTelegramServer({ token: TEST_TOKEN });
  t.after(() => tg.close());

  const api = new TelegramApi({ token: TEST_TOKEN, apiBase: tg.apiBase });

  const sent = await api.sendMessage(2001, "Статус **1**", {
    disableNotification: true,
  });
  assert.equal(sent.length, 1);
  const msgId = sent[0].message_id;
  const sentBody = tg.sentMessages(2001)[0];
  assert.equal(sentBody.disable_notification, true);
  assert.equal(sentBody.parse_mode, "HTML");

  // Edit with HTML formatting + secret scrubbing
  await api.editMessageText(2001, msgId, `Статус **2** ${TEST_TOKEN}`);
  const edit1 = tg.editedMessages(2001)[0];
  assert.equal(edit1.message_id, msgId);
  assert.equal(edit1.parse_mode, "HTML");
  assert.deepEqual(edit1.link_preview_options, { is_disabled: true });
  assert.equal(edit1.text, "Статус <b>2</b> [REDACTED]");
  assert.equal(edit1.text.includes(TEST_TOKEN), false);

  // Editing with identical content returns "message is not modified" 400 and must resolve cleanly
  const unchanged = await api.editMessageText(
    2001,
    msgId,
    `Статус **2** ${TEST_TOKEN}`,
  );
  assert.equal(unchanged, null);

  // HTTP 400 HTML parse error on edit falls back to plain text
  const editsBeforeFallback = tg.editedMessages(2001).length;
  tg.failNext("editMessageText", {
    status: 400,
    description: "Bad Request: can't parse entities: unclosed start tag",
  });
  await api.editMessageText(2001, msgId, "Статус **3**");
  const fallbackEdits = tg.editedMessages(2001).slice(editsBeforeFallback);
  assert.equal(fallbackEdits.length, 2);
  assert.equal(fallbackEdits[0].parse_mode, "HTML");
  assert.equal(fallbackEdits[1].parse_mode, undefined);
  assert.equal(fallbackEdits[1].text, "Статус **3**");

  // Non-parse 500 error on edit must still reject
  tg.failNext("editMessageText", { status: 500, description: "Server error" });
  await assert.rejects(
    () => api.editMessageText(2001, msgId, "Статус **4**"),
    (err) => err instanceof TelegramApiError && err.status === 500,
  );

  // deleteMessage sends chat_id and message_id
  await api.deleteMessage(2001, msgId);
  const deleted = tg.deletedMessages(2001);
  assert.equal(deleted.length, 1);
  assert.deepEqual(deleted[0], { chat_id: 2001, message_id: msgId });
});

test("TelegramBotRunner keeps a single silent in-place progress status on long turns, redacts commentary secrets, never deletes it, and posts the final or error reply after it", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });
  // Pre-seed a legacy skills/spruthub-master symlink to verify prepareEnvironment cleans it up.
  const legacySkillDir = path.join(harness.stateDir, "codex-home", "skills");
  await mkdir(legacySkillDir, { recursive: true });
  await symlink(
    path.join(REPO_ROOT, "skills", "spruthub-master"),
    path.join(legacySkillDir, "spruthub-master"),
  );
  const config = await loadTelegramConfig({ env: harness.baseEnv });

  const runner = new TelegramBotRunner({
    config: { ...config, turnTimeoutMs: 1000 },
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    interruptGraceMs: 150,
    progressDelayMs: 120,
    progressEditIntervalMs: 60,
    logger: () => {},
  });
  await runner.start();
  harness.onCleanup(() => runner.stop());
  await assert.rejects(
    lstat(path.join(legacySkillDir, "spruthub-master")),
    { code: "ENOENT" },
    "prepareEnvironment must remove legacy skills/spruthub-master symlink",
  );

  // 1. Long turn with NO commentary (also warms up the app-server child):
  //    the owner sees "typing" and then the reply, never a stock phrase in between
  const callsBeforeSilent = harness.tg.calls.length;
  harness.tg.pushUpdate(makePrivateMessageUpdate(701, 1001, "[LONG_SILENT]"));
  await waitFor(() =>
    harness.tg
      .sentMessages(1001)
      .some((m) => m.text === "Готово без комментариев."),
  );
  const silentTurnCalls = harness.tg.calls
    .slice(callsBeforeSilent)
    .filter(
      (c) =>
        (c.method === "sendMessage" ||
          c.method === "editMessageText" ||
          c.method === "deleteMessage") &&
        c.body.chat_id === 1001,
    );
  assert.deepEqual(
    silentTurnCalls.map((c) => c.body.text),
    ["Готово без комментариев."],
    "a slow turn without notes must bring only the reply",
  );
  assert.equal(silentTurnCalls[0].body.disable_notification, undefined);
  assert.ok(
    harness.tg.calls
      .slice(callsBeforeSilent)
      .some((c) => c.method === "sendChatAction" && c.body.action === "typing"),
    "the owner must still see that the bot is busy",
  );

  // 1b. The first note comes after the delay: it is shown when it comes
  const callsBeforeLate = harness.tg.calls.length;
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(702, 1001, "[LATE_COMMENTARY]"),
  );
  await waitFor(() =>
    harness.tg
      .sentMessages(1001)
      .some((m) => m.text === "Все датчики на связи."),
  );
  const lateSends = harness.tg.calls
    .slice(callsBeforeLate)
    .filter((c) => c.method === "sendMessage" && c.body.chat_id === 1001);
  assert.deepEqual(
    lateSends.map((c) => [c.body.text, c.body.disable_notification]),
    [
      ["Смотрю датчики.", true],
      ["Все датчики на связи.", undefined],
    ],
  );

  // 2. Fast turn on warm session (< progressDelayMs): ZERO progress messages, ZERO edits, ZERO deletes
  const callsBeforeFast = harness.tg.calls.length;
  harness.tg.pushUpdate(makePrivateMessageUpdate(703, 1001, "Быстрый запрос"));
  await waitFor(() =>
    harness.tg
      .sentMessages(1001)
      .some((m) => m.text === "Ответ[thr_1]: Быстрый запрос"),
  );
  const fastCalls = harness.tg.calls
    .slice(callsBeforeFast)
    .filter(
      (c) =>
        (c.method === "sendMessage" ||
          c.method === "editMessageText" ||
          c.method === "deleteMessage") &&
        c.body.chat_id === 1001,
    );
  assert.deepEqual(
    fastCalls.map((c) => c.method),
    ["sendMessage"],
    "fast turn must send only the final reply without any progress message",
  );
  assert.equal(fastCalls[0].body.text, "Ответ[thr_1]: Быстрый запрос");
  assert.equal(fastCalls[0].body.disable_notification, undefined);

  // 3. Long turn with commentary updates + secret in commentary:
  //    1 silent send -> in-place edit(s) on same message_id -> kept in chat -> final reply sent after
  const callsBeforeCommentary = harness.tg.calls.length;
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(
      704,
      1001,
      `[LONG_COMMENTARY] SECRET=${TEST_TOKEN}`,
    ),
  );
  await waitFor(() =>
    harness.tg
      .sentMessages(1001)
      .some((m) => m.text === "Итоговый ответ после диагностики."),
  );

  const commentaryCalls = harness.tg.calls
    .slice(callsBeforeCommentary)
    .filter(
      (c) =>
        (c.method === "sendMessage" ||
          c.method === "editMessageText" ||
          c.method === "deleteMessage") &&
        c.body.chat_id === 1001,
    );
  const sends = commentaryCalls.filter((c) => c.method === "sendMessage");
  const edits = commentaryCalls.filter((c) => c.method === "editMessageText");
  const deletes = commentaryCalls.filter((c) => c.method === "deleteMessage");

  assert.equal(
    sends.length,
    2,
    "must send exactly 1 silent progress message + 1 final reply",
  );
  assert.equal(
    sends[0].body.disable_notification,
    true,
    "progress status message must be silent",
  );
  assert.equal(
    sends[0].body.text.includes(TEST_TOKEN),
    false,
    "progress status must never leak TELEGRAM_BOT_TOKEN",
  );
  assert.match(sends[0].body.text, /\[REDACTED\]/);
  assert.ok(
    edits.length >= 1,
    "newer commentary must update the status message in place",
  );
  assert.equal(
    deletes.length,
    0,
    "progress status message must never be deleted",
  );

  const statusMsgId = edits[0].body.message_id;
  for (const edit of edits) {
    assert.equal(
      edit.body.message_id,
      statusMsgId,
      "all progress edits must target the same single status message",
    );
    assert.equal(
      edit.body.text.includes(TEST_TOKEN),
      false,
      "edited progress status must never leak TELEGRAM_BOT_TOKEN",
    );
  }
  assert.equal(
    edits[edits.length - 1].body.text,
    "Собираю ответ…",
    "final progress message must reflect the latest commentary before the final reply",
  );
  assert.equal(
    sends[1].body.disable_notification,
    undefined,
    "final reply must notify normally",
  );
  assert.equal(sends[1].body.text, "Итоговый ответ после диагностики.");

  // Verify chronological ordering: silent send < edits < final send (no delete)
  const idxSilentSend = commentaryCalls.indexOf(sends[0]);
  const idxLastEdit = commentaryCalls.indexOf(edits[edits.length - 1]);
  const idxFinalSend = commentaryCalls.indexOf(sends[1]);
  assert.ok(idxSilentSend < idxLastEdit, "edits must follow initial send");
  assert.ok(
    idxLastEdit < idxFinalSend,
    "all progress edits must finish before the final reply",
  );

  // 4. Long turn that times out without a note -> only the error reply
  const callsBeforeTimeout = harness.tg.calls.length;
  harness.tg.pushUpdate(makePrivateMessageUpdate(705, 1001, "[HANG]"));
  await waitFor(() => {
    const after = harness.tg.calls
      .slice(callsBeforeTimeout)
      .filter((c) => c.method === "sendMessage" && c.body.chat_id === 1001);
    return after.length >= 1;
  });
  const timeoutCalls = harness.tg.calls
    .slice(callsBeforeTimeout)
    .filter(
      (c) =>
        (c.method === "sendMessage" || c.method === "deleteMessage") &&
        c.body.chat_id === 1001,
    );
  assert.deepEqual(
    timeoutCalls.map((c) => c.method),
    ["sendMessage"],
  );
  assert.equal(timeoutCalls[0].body.disable_notification, undefined);

  await runner.stop();

  // 5. Large progressEditIntervalMs: throttled latest commentary still flushes
  //    on finish() before the final reply, and never deletes the status message.
  const runnerSlowEdit = new TelegramBotRunner({
    config: { ...config, turnTimeoutMs: 1500 },
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    interruptGraceMs: 150,
    progressDelayMs: 90,
    progressEditIntervalMs: 10_000,
    logger: () => {},
  });
  await runnerSlowEdit.start();
  harness.onCleanup(() => runnerSlowEdit.stop());

  harness.tg.pushUpdate(makePrivateMessageUpdate(706, 1001, "Прогрев flush"));
  await waitFor(() =>
    harness.tg
      .sentMessages(1001)
      .some((m) => m.text === "Ответ[thr_1]: Прогрев flush"),
  );

  const callsBeforeFlush = harness.tg.calls.length;
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(707, 1001, "[LONG_COMMENTARY] SECRET=none"),
  );
  await waitFor(() =>
    harness.tg.calls
      .slice(callsBeforeFlush)
      .some(
        (c) =>
          c.method === "sendMessage" &&
          c.body.text === "Итоговый ответ после диагностики.",
      ),
  );
  const flushCalls = harness.tg.calls
    .slice(callsBeforeFlush)
    .filter(
      (c) =>
        (c.method === "sendMessage" ||
          c.method === "editMessageText" ||
          c.method === "deleteMessage") &&
        c.body.chat_id === 1001,
    );
  assert.deepEqual(
    flushCalls.map((c) => c.method),
    ["sendMessage", "editMessageText", "sendMessage"],
    "throttled commentary must flush once on finish() before final reply without deleting",
  );
  assert.equal(flushCalls[1].body.text, "Собираю ответ…");
});

test("TelegramBotRunner does not retry-storm on progress editMessageText 429, permanent 400, or 500 errors and still delivers final replies", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });
  const config = await loadTelegramConfig({ env: harness.baseEnv });

  const runner = new TelegramBotRunner({
    config: { ...config, turnTimeoutMs: 1500 },
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    interruptGraceMs: 150,
    progressDelayMs: 90,
    progressEditIntervalMs: 30,
    logger: () => {},
  });
  await runner.start();
  harness.onCleanup(() => runner.stop());

  // Warm up app-server child first so turn timings are deterministic
  harness.tg.pushUpdate(makePrivateMessageUpdate(800, 1001, "Прогрев"));
  await waitFor(() =>
    harness.tg
      .sentMessages(1001)
      .some((m) => m.text === "Ответ[thr_1]: Прогрев"),
  );

  // Case A: Persistent HTTP 429 with retry_after=30 on editMessageText must back off instead of retry-storming
  const callsBefore429 = harness.tg.calls.length;
  for (let i = 0; i < 6; i += 1) {
    harness.tg.failNext("editMessageText", {
      status: 429,
      description: "Too Many Requests: retry after 30",
      parameters: { retry_after: 30 },
    });
  }
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(801, 1001, "[LONG_COMMENTARY] SECRET=none"),
  );
  await waitFor(() =>
    harness.tg.calls
      .slice(callsBefore429)
      .some(
        (c) =>
          c.method === "sendMessage" &&
          c.body.text === "Итоговый ответ после диагностики.",
      ),
  );
  const calls429 = harness.tg.calls
    .slice(callsBefore429)
    .filter((c) => c.body.chat_id === 1001);
  const edits429 = calls429.filter((c) => c.method === "editMessageText");
  const deletes429 = calls429.filter((c) => c.method === "deleteMessage");
  assert.equal(
    edits429.length,
    1,
    `HTTP 429 retry_after=30 must not retry-storm editMessageText (got ${edits429.length} calls)`,
  );
  assert.equal(
    deletes429.length,
    0,
    "status message must not be deleted after 429 edit failure",
  );

  // Case B: Persistent HTTP 400 "message to edit not found" disables further edits & skips delete
  harness.tg.clearFaults("editMessageText");
  const callsBefore400 = harness.tg.calls.length;
  for (let i = 0; i < 6; i += 1) {
    harness.tg.failNext("editMessageText", {
      status: 400,
      description: "Bad Request: message to edit not found",
    });
  }
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(802, 1001, "[LONG_COMMENTARY] SECRET=none"),
  );
  await waitFor(() =>
    harness.tg.calls
      .slice(callsBefore400)
      .some(
        (c) =>
          c.method === "sendMessage" &&
          c.body.text === "Итоговый ответ после диагностики.",
      ),
  );
  const calls400 = harness.tg.calls
    .slice(callsBefore400)
    .filter((c) => c.body.chat_id === 1001);
  const edits400 = calls400.filter((c) => c.method === "editMessageText");
  const deletes400 = calls400.filter((c) => c.method === "deleteMessage");
  assert.equal(
    edits400.length,
    1,
    `permanent 400 edit failure must stop further edits (got ${edits400.length} calls)`,
  );
  assert.equal(
    deletes400.length,
    0,
    "vanished status message (message to edit not found) must not trigger pointless deleteMessage",
  );

  await runner.stop();

  // Case C: progressEditIntervalMs=0 with persistent HTTP 500 on editMessageText must not spin/starve
  harness.tg.clearFaults("editMessageText");
  const runnerZero = new TelegramBotRunner({
    config: { ...config, turnTimeoutMs: 1500 },
    env: harness.baseEnv,
    pollTimeoutSec: 1,
    interruptGraceMs: 150,
    progressDelayMs: 90,
    progressEditIntervalMs: 0,
    logger: () => {},
  });
  await runnerZero.start();
  harness.onCleanup(() => runnerZero.stop());

  harness.tg.pushUpdate(makePrivateMessageUpdate(803, 1001, "Прогрев 2"));
  await waitFor(() =>
    harness.tg
      .sentMessages(1001)
      .some((m) => m.text === "Ответ[thr_1]: Прогрев 2"),
  );

  const callsBefore500 = harness.tg.calls.length;
  for (let i = 0; i < 6; i += 1) {
    harness.tg.failNext("editMessageText", {
      status: 500,
      description: "Internal Server Error",
    });
  }
  harness.tg.pushUpdate(
    makePrivateMessageUpdate(804, 1001, "[LONG_COMMENTARY] SECRET=none"),
  );
  await waitFor(() =>
    harness.tg.calls
      .slice(callsBefore500)
      .some(
        (c) =>
          c.method === "sendMessage" &&
          c.body.text === "Итоговый ответ после диагностики.",
      ),
  );
  const edits500 = harness.tg.calls
    .slice(callsBefore500)
    .filter((c) => c.method === "editMessageText" && c.body.chat_id === 1001);
  assert.ok(
    edits500.length >= 1 && edits500.length <= 2,
    `HTTP 500 with progressEditIntervalMs=0 must never retry-storm same text (got ${edits500.length} calls)`,
  );
});

test("splitTelegramHtmlChunks and TelegramApi never emit empty HTML chunks or exceed tiny maxLength with entities", async (t) => {
  const { splitTelegramHtmlChunks } = await import(
    "../telegram/format-html.mjs"
  );
  const { TelegramApi } = await import("../telegram/telegram-api.mjs");

  // 1. Fenced code block split around a blank line or trailing blank line (P2)
  const codeWithBlankLine = `\`\`\`js\n${"a".repeat(66)}\n\n${"b".repeat(66)}\n\`\`\``;
  const blankSplitChunks = splitTelegramHtmlChunks(codeWithBlankLine, 90);
  assert.equal(blankSplitChunks.length, 2);
  for (const chunk of blankSplitChunks) {
    assertValidTelegramHtml(chunk.html, 90);
    assert.ok(chunk.plain.length > 0 && chunk.plain.length <= 90);
  }
  assert.ok(blankSplitChunks[0].html.includes("a".repeat(66)));
  assert.ok(blankSplitChunks[1].html.includes("b".repeat(66)));

  const codeTrailingBlank = `\`\`\`js\n${"a".repeat(66)}\n\n\`\`\``;
  const trailingBlankChunks = splitTelegramHtmlChunks(codeTrailingBlank, 90);
  assert.equal(trailingBlankChunks.length, 1);
  assertValidTelegramHtml(trailingBlankChunks[0].html, 90);

  // 2. Empty and whitespace-only fenced code blocks & whitespace-only inline code spans (P2)
  const tg = await startMockTelegramServer({ token: TEST_TOKEN });
  t.after(() => tg.close());
  const api = new TelegramApi({ token: TEST_TOKEN, apiBase: tg.apiBase });

  for (const sample of [
    "```\n```",
    "```\n   \n```",
    "```json\n   \t  \n```",
    "`   `",
  ]) {
    const chunks = splitTelegramHtmlChunks(sample, 90);
    assert.ok(
      chunks.length >= 1,
      `sample ${JSON.stringify(sample)} must yield chunks`,
    );
    for (const chunk of chunks) {
      assertValidTelegramHtml(chunk.html, 90);
      assert.ok(chunk.plain.length > 0 && chunk.plain.length <= 90);
    }
    // Must succeed against Telegram mock server rejecting visibly-empty HTML
    const delivered = await api.sendMessage(3001, sample);
    assert.ok(delivered.length >= 1);
  }

  // Oversized inline code span containing a huge whitespace run must not emit whitespace-only <code> chunk
  const spacedInlineCode = `\`${"a".repeat(35)}${" ".repeat(70)}${"b".repeat(35)}\``;
  const spacedInlineChunks = splitTelegramHtmlChunks(spacedInlineCode, 50);
  assert.ok(spacedInlineChunks.length >= 2);
  for (const chunk of spacedInlineChunks) {
    assertValidTelegramHtml(chunk.html, 50);
    assert.ok(chunk.plain.length > 0 && chunk.plain.length <= 50);
  }

  // 3. Fenced code block at maxLength in 25..29 with HTML-escapable chars must never exceed maxLength (P3)
  for (const maxLen of [25, 26, 27, 28, 29]) {
    for (const sample of ["```\n&&&\n```", "```\n&&&&&&&&&&\n```"]) {
      const chunks = splitTelegramHtmlChunks(sample, maxLen);
      assert.ok(chunks.length >= 1);
      for (const chunk of chunks) {
        assertValidTelegramHtml(chunk.html, maxLen);
        assert.ok(chunk.plain.length > 0 && chunk.plain.length <= maxLen);
        assertNoLoneSurrogates(chunk.plain, `code plain maxLen=${maxLen}`);
      }
    }
  }
});

test("bot process survives transient startup and post-sleep poll errors without exiting 0, while failing fast on 401", async (t) => {
  const { loadTelegramConfig, TelegramBotRunner } = await loadTelegramModules();
  const harness = await createTestHarness(t, { allowedUserIds: "1001" });

  // 1. Fatal 401 on startup fails immediately without looping.
  harness.tg.failNext("deleteWebhook", {
    status: 401,
    description: "Unauthorized",
  });
  const config = await loadTelegramConfig({ env: harness.baseEnv });
  const failingRunner = new TelegramBotRunner({
    config,
    env: harness.baseEnv,
    retryDelayMs: 50,
    logger: () => {},
  });
  harness.onCleanup(() => failingRunner.stop());
  await assert.rejects(
    () => failingRunner.start(),
    (err) => err?.status === 401,
    "401 Unauthorized on startup must fail fast instead of retrying",
  );
  assert.equal(
    harness.tg.calls.filter((c) => c.method === "deleteWebhook").length,
    1,
    "401 must not retry deleteWebhook",
  );

  // 2. Real child process survives transient startup error (503) AND post-sleep
  //    poll error (502 -> backoff sleepAbortable) without exiting with code 0.
  harness.tg.failNext("deleteWebhook", {
    status: 503,
    description: "Service Unavailable",
  });
  harness.tg.failNext("getUpdates", {
    status: 502,
    description: "Bad Gateway",
  });

  const child = spawn(process.execPath, [BOT_ENTRY], {
    cwd: REPO_ROOT,
    env: harness.baseEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let exitInfo = null;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
  });
  harness.onCleanup(async () => {
    if (exitInfo === null) {
      child.kill("SIGKILL");
      await exited;
    }
  });

  // Bot must retry startup after 503, start polling, hit 502 poll error,
  // stay alive through backoff sleep, and answer a subsequent /status command.
  await waitFor(
    () => {
      if (exitInfo !== null) {
        throw new Error(
          `bot exited prematurely during startup/poll retry (code=${exitInfo.code}, signal=${exitInfo.signal}): ${stderr}`,
        );
      }
      return stderr.includes("[telegram] poll error:");
    },
    { timeoutMs: 8000 },
  );

  harness.tg.pushUpdate(makePrivateMessageUpdate(901, 1001, "/status"));
  await waitFor(
    () => {
      if (exitInfo !== null) {
        throw new Error(
          `bot exited prematurely after poll error (code=${exitInfo.code}, signal=${exitInfo.signal}): ${stderr}`,
        );
      }
      return harness.tg
        .sentMessages(1001)
        .some((m) => m.text.includes("Состояние бота:"));
    },
    { timeoutMs: 8000 },
  );
  assert.equal(
    exitInfo,
    null,
    "bot process must remain running after recovering from poll error",
  );

  // Clean SIGTERM shutdown must exit promptly with code 0.
  child.kill("SIGTERM");
  let shutdownTimer;
  const finalExit = await Promise.race([
    exited,
    new Promise((_, reject) => {
      shutdownTimer = setTimeout(
        () => reject(new Error("SIGTERM shutdown hung")),
        4000,
      );
      shutdownTimer.unref?.();
    }),
  ]).finally(() => {
    clearTimeout(shutdownTimer);
  });
  assert.equal(finalExit.code, 0);
});

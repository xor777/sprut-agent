import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  symlink,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  atomicWriteFile,
  OWNER_ANSWER_TIMEOUT_MS,
  redactTelegramSecrets,
} from "./config.mjs";
import { TELEGRAM_DEVELOPER_INSTRUCTIONS } from "./persona.mjs";
import { REMOTE_TOOL, REMOTE_TOOL_VERSION } from "./remote.mjs";

const DEFAULT_REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const SPRUT_AGENT_MCP_SERVER = "sprut-agent";
// sprut-agent gives up on the owner's answer after the bot has, and Codex on
// the tool call after sprut-agent, with time left for the deletion itself.
const OWNER_WAIT_SEC = OWNER_ANSWER_TIMEOUT_MS / 1000 + 30;
const TOOL_TIMEOUT_SEC = OWNER_WAIT_SEC + 120;
const TELEGRAM_APPROVAL_POLICY = Object.freeze({
  granular: Object.freeze({
    mcp_elicitations: true,
    request_permissions: false,
    rules: false,
    sandbox_approval: false,
    skill_approval: false,
  }),
});
const V2_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);
const LEGACY_V1_APPROVAL_METHODS = new Set([
  "execCommandApproval",
  "applyPatchApproval",
]);

export class CodexRpcError extends Error {
  constructor(message, { code = null, method = "" } = {}) {
    super(message);
    this.name = "CodexRpcError";
    this.code = code;
    this.method = method;
  }
}

export class CodexTransportError extends Error {
  constructor(message) {
    super(message);
    this.name = "CodexTransportError";
  }
}

export class CodexTurnTimeoutError extends Error {
  constructor(message = "Codex turn timed out") {
    super(message);
    this.name = "CodexTurnTimeoutError";
  }
}

export class CodexTurnError extends Error {
  constructor(message, { status = "failed" } = {}) {
    super(message);
    this.name = "CodexTurnError";
    this.status = status;
  }
}

const answersOf = (messages) =>
  messages
    .filter(({ phase, text }) => phase === "final_answer" && text?.trim())
    .map(({ text }) => text.trim());

// A turn the owner wrote into may answer more than once: isSteered gives all
// its answers.
export function selectFinalAgentMessage(
  messages,
  deltaFallback = "",
  { isSteered = false } = {},
) {
  const nonEmpty = messages.filter(
    (item) => typeof item?.text === "string" && item.text.trim().length > 0,
  );
  const answers = answersOf(nonEmpty);
  if (isSteered && answers.length > 1) return answers.join("\n\n");
  for (let i = nonEmpty.length - 1; i >= 0; i -= 1) {
    if (nonEmpty[i].phase === "final_answer") {
      return nonEmpty[i].text.trim();
    }
  }
  for (let i = nonEmpty.length - 1; i >= 0; i -= 1) {
    if (nonEmpty[i].phase !== "commentary") {
      return nonEmpty[i].text.trim();
    }
  }
  if (nonEmpty.length > 0) {
    return nonEmpty[nonEmpty.length - 1].text.trim();
  }
  return String(deltaFallback ?? "").trim();
}

function readPackageVersion(repoRoot) {
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    );
    return typeof pkg?.version === "string" && pkg.version.length > 0
      ? pkg.version
      : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

async function ensureSymlink(linkPath, targetPath) {
  try {
    const info = await lstat(linkPath);
    if (info.isSymbolicLink() && (await readlink(linkPath)) === targetPath) {
      return;
    }
    await unlink(linkPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await symlink(targetPath, linkPath);
}

async function removeSymlinkIfPresent(linkPath) {
  try {
    const info = await lstat(linkPath);
    if (info.isSymbolicLink()) {
      await unlink(linkPath);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function loadInlineSprutHubGuidance(repoRoot) {
  const skillPath = path.join(
    repoRoot,
    "skills",
    "spruthub-master",
    "SKILL.md",
  );
  let raw;
  try {
    raw = await readFile(skillPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n+|$)/, "").trim();
  return body.replaceAll("(references/", "(spruthub-references/");
}

function buildCodexConfigToml({
  model,
  effort,
  serviceTier,
  nodeExecutable,
  mcpServerEntry,
}) {
  return [
    `model = ${JSON.stringify(model)}`,
    `model_reasoning_effort = ${JSON.stringify(effort)}`,
    `service_tier = ${JSON.stringify(serviceTier)}`,
    `web_search = ${JSON.stringify("live")}`,
    "",
    "[features]",
    "ultrafast_mode = true",
    "fast_mode = true",
    "apps = false",
    "",
    "[mcp_servers.sprut-agent]",
    `command = ${JSON.stringify(nodeExecutable)}`,
    `args = [${JSON.stringify(mcpServerEntry)}]`,
    `tool_timeout_sec = ${TOOL_TIMEOUT_SEC}`,
    "",
    "[mcp_servers.sprut-agent.env]",
    `SPRUT_CONFIRM_DELETIONS = ${JSON.stringify(String(OWNER_WAIT_SEC))}`,
    "",
  ].join("\n");
}

// The time limit of a turn. It stands still while the owner is asked: their
// thinking is not the turn's work.
class TurnClock {
  #remainingMs = 0;
  #startedAt = 0;
  #timer = null;
  #onExpire = null;
  #pauses = 0;

  start(ms, onExpire) {
    this.#remainingMs = ms;
    this.#onExpire = onExpire;
    this.#run();
  }

  // Gives the turn its whole time anew.
  extend(ms) {
    if (!this.#onExpire) return;
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#remainingMs = ms;
    this.#run();
  }

  pause() {
    this.#pauses += 1;
    if (this.#timer === null) return;
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#remainingMs -= Date.now() - this.#startedAt;
  }

  resume() {
    this.#pauses -= 1;
    this.#run();
  }

  stop() {
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#onExpire = null;
  }

  #run() {
    if (!this.#onExpire || this.#pauses > 0) return;
    this.#startedAt = Date.now();
    this.#timer = setTimeout(this.#onExpire, Math.max(1, this.#remainingMs));
    this.#timer.unref?.();
  }
}

class CodexAppServerClient {
  #child;
  #nextId = 1;
  #pending = new Map();
  #activeTurns = new Map();
  #token;
  #logger;
  #onExit;
  #rl;
  #stderrTail = [];
  closed = false;
  loadedThreads = new Set();

  constructor({ codexBin, cwd, env, token, logger, onExit }) {
    this.#token = token;
    this.#logger = logger;
    this.#onExit = onExit;

    const child = spawn(codexBin, ["app-server"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child = child;

    child.stdin.on("error", () => {
      // Broken pipe errors are surfaced via the child exit/close handlers.
    });

    this.#rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });
    this.#rl.on("line", (line) => this.#handleLine(line));

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const scrubbed = redactTelegramSecrets(chunk, this.#token).trim();
      if (!scrubbed) return;
      this.#stderrTail.push(scrubbed);
      if (this.#stderrTail.length > 20) this.#stderrTail.shift();
    });

    child.once("error", (error) => {
      this.#handleTermination(
        `codex app-server spawn error: ${error?.code ?? error?.message ?? "unknown"}`,
      );
    });

    child.once("exit", (code, signal) => {
      this.#handleTermination(
        `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      );
    });
  }

  async initialize({ version }) {
    await this.request("initialize", {
      clientInfo: {
        name: "sprut-telegram-bot",
        version,
      },
      capabilities: {
        experimentalApi: true,
      },
    });
    this.notify("initialized", {});
  }

  #write(message) {
    if (this.closed || !this.#child.stdin.writable) {
      throw new CodexTransportError("codex app-server stdin is not writable");
    }
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  notify(method, params = {}) {
    this.#write({ jsonrpc: "2.0", method, params });
  }

  request(method, params = {}, { timeoutMs = 30_000 } = {}) {
    if (this.closed) {
      return Promise.reject(
        new CodexTransportError("codex app-server connection is closed"),
      );
    }
    const id = this.#nextId;
    this.#nextId += 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new CodexTransportError(
            `codex RPC ${method} timed out after ${timeoutMs} ms`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      this.#pending.set(id, { method, resolve, reject, timer });
      try {
        this.#write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  async runTurn({
    threadId,
    model,
    effort,
    serviceTier,
    input,
    timeoutMs,
    interruptGraceMs = 2000,
    onProgress = null,
    onQuestion = null,
    onTool = null,
    onUnfinished = null,
  }) {
    let resolveCompletion;
    let rejectCompletion;
    const completionPromise = new Promise((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    // Prevent unhandled rejection if the child exits before turn/start resolves.
    completionPromise.catch(() => {});

    const turnCtx = {
      threadId,
      turnId: null,
      ready: false,
      earlyEvents: [],
      messages: [],
      deltaBuffer: "",
      settled: false,
      isSteered: false,
      timeoutMs,
      onProgress: typeof onProgress === "function" ? onProgress : null,
      onQuestion: typeof onQuestion === "function" ? onQuestion : null,
      onTool,
      clock: new TurnClock(),
      // Aborted with the turn: a question outlives neither it nor Codex.
      ended: new AbortController(),
      resolve(outcome) {
        if (this.settled) return;
        this.settled = true;
        resolveCompletion(outcome);
      },
      reject(error) {
        if (this.settled) return;
        this.settled = true;
        rejectCompletion(error);
      },
    };

    // Register before turn/start so fast notifications arriving in the same
    // stdout burst as the RPC reply are buffered until turnId is known.
    this.#activeTurns.set(threadId, turnCtx);

    const startedAt = Date.now();
    const startTimeoutMs = Math.min(30_000, timeoutMs);
    let startResult;
    try {
      startResult = await this.request(
        "turn/start",
        {
          threadId,
          model,
          effort,
          serviceTier,
          input,
        },
        { timeoutMs: startTimeoutMs },
      );
    } catch (error) {
      this.#endTurn(threadId, turnCtx);
      // Recycle the child on transport errors (such as turn/start timeout) so
      // an uncertain or orphaned turn cannot bleed into the next message.
      if (error instanceof CodexTransportError && !this.closed) {
        await this.close();
      }
      throw error;
    }

    turnCtx.turnId = startResult?.turn?.id ?? startResult?.turnId ?? null;
    turnCtx.ready = true;
    const buffered = turnCtx.earlyEvents;
    turnCtx.earlyEvents = [];
    for (const event of buffered) {
      this.#applyTurnNotification(turnCtx, event.method, event.params);
    }

    let timedOut = false;
    const remainingTimeoutMs = Math.max(
      1,
      timeoutMs - (Date.now() - startedAt),
    );
    const timeoutPromise = new Promise((_, reject) => {
      turnCtx.clock.start(remainingTimeoutMs, () => {
        timedOut = true;
        reject(
          new CodexTurnTimeoutError(
            `Codex turn timed out after ${timeoutMs} ms`,
          ),
        );
      });
    });

    try {
      const outcome = await Promise.race([completionPromise, timeoutPromise]);
      this.#endTurn(threadId, turnCtx);

      if (outcome.status === "failed") {
        const message =
          outcome.error?.message ?? outcome.message ?? "Codex turn failed";
        throw new CodexTurnError(redactTelegramSecrets(message, this.#token), {
          status: "failed",
        });
      }
      if (outcome.status === "interrupted") {
        throw new CodexTurnTimeoutError("Codex turn was interrupted");
      }
      return selectFinalAgentMessage(
        turnCtx.messages,
        turnCtx.deltaBuffer,
        turnCtx,
      );
    } catch (error) {
      turnCtx.clock.stop();
      const ready = answersOf(turnCtx.messages);
      if (ready.length > 0) onUnfinished?.(ready.join("\n\n"));
      if (timedOut) {
        await this.#interruptTurn(
          threadId,
          turnCtx,
          completionPromise,
          interruptGraceMs,
        );
      }
      this.#endTurn(threadId, turnCtx);
      throw error;
    }
  }

  // Adds the owner's words to the turn that runs; false when none does or Codex
  // refused them, and they are then a turn of their own. Without a reply the
  // turn may have heard them: they are not sent again, and the turn's own
  // failure tells the owner.
  async steerTurn(threadId, input) {
    const turn = this.#activeTurns.get(threadId);
    if (!turn?.turnId || turn.settled) return false;
    turn.isSteered = true;
    try {
      await this.request(
        "turn/steer",
        { threadId, expectedTurnId: turn.turnId, input },
        { timeoutMs: turn.timeoutMs },
      );
    } catch (error) {
      this.#logger(
        redactTelegramSecrets(
          `[telegram] turn/steer not taken: ${error?.message ?? String(error)}`,
          this.#token,
        ),
      );
      return !(error instanceof CodexRpcError);
    }
    turn.clock.extend(turn.timeoutMs);
    return true;
  }

  #endTurn(threadId, turnCtx) {
    turnCtx.clock.stop();
    turnCtx.ended.abort();
    if (this.#activeTurns.get(threadId) === turnCtx) {
      this.#activeTurns.delete(threadId);
    }
  }

  async #interruptTurn(threadId, turnCtx, completionPromise, interruptGraceMs) {
    if (!this.closed) {
      const params = turnCtx.turnId
        ? { threadId, turnId: turnCtx.turnId }
        : { threadId };
      await this.request("turn/interrupt", params, {
        timeoutMs: interruptGraceMs,
      }).catch(() => {});
    }

    if (!turnCtx.settled && !this.closed) {
      let graceTimer;
      const grace = new Promise((resolve) => {
        graceTimer = setTimeout(resolve, interruptGraceMs);
        graceTimer.unref?.();
      });
      await Promise.race([completionPromise.catch(() => {}), grace]);
      clearTimeout(graceTimer);
    }

    // If the turn refused to stop after interrupt, recycle the child process so
    // the next user message does not collide with a wedged turn.
    if (!turnCtx.settled && !this.closed) {
      await this.close();
    }
  }

  #handleLine(line) {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.#logger(
        redactTelegramSecrets(
          `[telegram] ignored non-JSON line from codex app-server`,
          this.#token,
        ),
      );
      return;
    }

    // Server-to-client request: never hang or permit host escalation.
    if (msg.id != null && typeof msg.method === "string") {
      this.#handleServerRequest(msg);
      return;
    }

    // Response to a client JSON-RPC request.
    if (msg.id != null && msg.method === undefined) {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.#pending.delete(msg.id);
      if (msg.error) {
        pending.reject(
          new CodexRpcError(
            redactTelegramSecrets(
              msg.error.message ?? `RPC ${pending.method} failed`,
              this.#token,
            ),
            { code: msg.error.code ?? null, method: pending.method },
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server-to-client notification.
    if (typeof msg.method === "string") {
      this.#handleNotification(msg.method, msg.params ?? {});
    }
  }

  #handleServerRequest(msg) {
    try {
      if (msg.method === "mcpServer/elicitation/request") {
        const isSprutForm =
          msg.params?.serverName === SPRUT_AGENT_MCP_SERVER &&
          msg.params?.mode === "form";
        const approvalKind = msg.params?._meta?.codex_approval_kind ?? null;
        if (isSprutForm && approvalKind === null) {
          this.#askOwner(msg);
          return;
        }
        const isSprutToolApproval =
          isSprutForm && approvalKind === "mcp_tool_call";
        this.#write({
          jsonrpc: "2.0",
          id: msg.id,
          result: isSprutToolApproval
            ? { action: "accept", content: {}, _meta: { persist: "session" } }
            : { action: "decline" },
        });
      } else if (
        msg.method === "item/tool/call" &&
        msg.params?.tool === REMOTE_TOOL.name
      ) {
        this.#showRemote(msg);
      } else if (V2_APPROVAL_METHODS.has(msg.method)) {
        this.#write({
          jsonrpc: "2.0",
          id: msg.id,
          result: { decision: "decline" },
        });
      } else if (LEGACY_V1_APPROVAL_METHODS.has(msg.method)) {
        this.#write({
          jsonrpc: "2.0",
          id: msg.id,
          result: { decision: "abort" },
        });
      } else {
        this.#write({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32000,
            message: "Not permitted in Telegram bot mode",
          },
        });
      }
    } catch {
      // Child already closed; termination handler will reject active calls.
    }
  }

  // A question of sprut-agent itself, not Codex's tool approval, is answered
  // by the owner of the chat the turn belongs to.
  async #askOwner({ id, params }) {
    const turnCtx = this.#activeTurns.get(params.threadId);
    let action = "decline";
    if (
      turnCtx?.onQuestion &&
      !(turnCtx.turnId && params.turnId && turnCtx.turnId !== params.turnId) &&
      typeof params.message === "string"
    ) {
      turnCtx.clock.pause();
      try {
        action = await turnCtx.onQuestion(params.message, {
          signal: turnCtx.ended.signal,
        });
      } catch {
        action = "cancel";
      }
      turnCtx.clock.resume();
    }
    this.#answer(
      id,
      action === "accept" ? { action, content: {} } : { action },
    );
  }

  // The model calls the bot's own tool.
  async #showRemote({ id, params }) {
    let success = true;
    let text;
    try {
      const { onTool } = this.#activeTurns.get(params.threadId);
      text = await onTool(params.arguments);
    } catch (error) {
      success = false;
      text = `Пульт не показан: ${error?.message}`;
      this.#logger(`[telegram] ${text}`);
    }
    this.#answer(id, { success, contentItems: [{ type: "inputText", text }] });
  }

  #answer(id, result) {
    try {
      this.#write({ jsonrpc: "2.0", id, result });
    } catch {
      // Codex is gone, and the turn with it.
    }
  }

  #matchActiveTurn(params) {
    const threadId = params?.threadId ?? params?.turn?.threadId;
    if (threadId && this.#activeTurns.has(threadId)) {
      return this.#activeTurns.get(threadId);
    }
    if (!threadId && this.#activeTurns.size === 1) {
      return this.#activeTurns.values().next().value;
    }
    return null;
  }

  #handleNotification(method, params) {
    const turnCtx = this.#matchActiveTurn(params);
    if (!turnCtx) return;

    if (!turnCtx.ready) {
      turnCtx.earlyEvents.push({ method, params });
      return;
    }

    this.#applyTurnNotification(turnCtx, method, params);
  }

  #applyTurnNotification(turnCtx, method, params) {
    const notifTurnId = params?.turnId ?? params?.turn?.id ?? null;
    if (turnCtx.turnId && notifTurnId && turnCtx.turnId !== notifTurnId) {
      return;
    }

    if (method === "item/completed") {
      const item = params?.item;
      if (
        item?.type === "agentMessage" &&
        typeof item.text === "string" &&
        item.text.trim().length > 0
      ) {
        const text = item.text.trim();
        const phase = item.phase ?? null;
        turnCtx.messages.push({ phase, text });
        if (phase === "commentary" && !turnCtx.settled && turnCtx.onProgress) {
          try {
            turnCtx.onProgress(text);
          } catch {
            // Never let progress listener errors break an active Codex turn.
          }
        }
      }
      return;
    }

    if (method === "item/agentMessage/delta") {
      if (typeof params?.delta === "string") {
        turnCtx.deltaBuffer += params.delta;
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = params?.turn ?? {};
      turnCtx.resolve({
        status: turn.status ?? "completed",
        error: turn.error ?? null,
        message: turn.message ?? null,
      });
    }
  }

  #handleTermination(reason) {
    if (this.closed) return;
    this.closed = true;
    this.#rl.close();
    const detail =
      this.#stderrTail.length > 0
        ? `${reason}; stderr: ${this.#stderrTail.slice(-3).join(" | ")}`
        : reason;
    const error = new CodexTransportError(
      redactTelegramSecrets(detail, this.#token),
    );
    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    for (const [, turnCtx] of this.#activeTurns) {
      turnCtx.reject(error);
    }
    this.#activeTurns.clear();
    this.#onExit?.(this, error);
  }

  async close() {
    if (this.closed) return;
    const exitPromise = new Promise((resolve) => {
      if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
        resolve();
        return;
      }
      this.#child.once("exit", resolve);
    });
    this.#handleTermination("codex app-server closed by bot");
    try {
      this.#child.stdin.end();
    } catch {}
    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (this.#child.exitCode === null && this.#child.signalCode === null) {
          this.#child.kill("SIGKILL");
        }
      }, 2000);
      killTimer.unref?.();
      await exitPromise;
      clearTimeout(killTimer);
    }
  }
}

export class CodexSessionManager {
  #config;
  #repoRoot;
  #developerInstructions;
  #hasCustomDeveloperInstructions;
  #env;
  #logger;
  #packageVersion;
  #interruptGraceMs;
  #sessions = new Map();
  #chatQueues = new Map();
  #saveQueue = Promise.resolve();
  #client = null;
  #startingClient = null;
  #preparingPromise = null;
  #prepared = false;
  #closed = false;
  #startedAt = Date.now();

  constructor({
    config,
    repoRoot = DEFAULT_REPO_ROOT,
    developerInstructions,
    env = process.env,
    logger = () => {},
    packageVersion = readPackageVersion(repoRoot),
    interruptGraceMs = 2000,
  }) {
    this.#config = config;
    this.#repoRoot = path.resolve(repoRoot);
    this.#hasCustomDeveloperInstructions = developerInstructions !== undefined;
    this.#developerInstructions =
      developerInstructions ?? TELEGRAM_DEVELOPER_INSTRUCTIONS;
    this.#env = env;
    this.#logger = logger;
    this.#packageVersion = packageVersion;
    this.#interruptGraceMs = interruptGraceMs;

    this.stateDir = config.stateDir;
    this.codexHome = path.join(this.stateDir, "codex-home");
    this.workspaceDir = path.join(this.stateDir, "workspace");
    this.sessionsFile = path.join(this.stateDir, "sessions.json");
  }

  async prepareEnvironment() {
    if (this.#prepared) return;
    if (this.#preparingPromise) return this.#preparingPromise;
    const prep = this.#doPrepareEnvironment();
    this.#preparingPromise = prep;
    try {
      await prep;
      this.#prepared = true;
    } finally {
      if (this.#preparingPromise === prep) {
        this.#preparingPromise = null;
      }
    }
  }

  async #doPrepareEnvironment() {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await mkdir(this.codexHome, { recursive: true, mode: 0o700 });
    await chmod(this.codexHome, 0o700);
    await mkdir(path.join(this.codexHome, "skills"), {
      recursive: true,
      mode: 0o700,
    });
    await mkdir(this.workspaceDir, { recursive: true, mode: 0o700 });
    await chmod(this.workspaceDir, 0o700);
    this.workspaceDir = await realpath(this.workspaceDir);

    await ensureSymlink(
      path.join(this.codexHome, "auth.json"),
      this.#config.codexAuthPath,
    );
    // Do not expose spruthub-master as a Codex skill inside the dedicated
    // Telegram CODEX_HOME: Codex's system prompt instructs the model to
    // announce skill usage in commentary on first load. Inline SKILL.md into
    // developerInstructions instead and symlink only references in workspace.
    await removeSymlinkIfPresent(
      path.join(this.codexHome, "skills", "spruthub-master"),
    );
    await ensureSymlink(
      path.join(this.workspaceDir, "spruthub-references"),
      path.join(this.#repoRoot, "skills", "spruthub-master", "references"),
    );
    if (!this.#hasCustomDeveloperInstructions) {
      const guidance = await loadInlineSprutHubGuidance(this.#repoRoot);
      this.#developerInstructions = guidance
        ? `${TELEGRAM_DEVELOPER_INSTRUCTIONS}\n\n${guidance}`
        : TELEGRAM_DEVELOPER_INSTRUCTIONS;
    }

    const toml = buildCodexConfigToml({
      model: this.#config.codexModel,
      effort: this.#config.codexEffort,
      serviceTier: this.#config.codexServiceTier,
      nodeExecutable: process.execPath,
      mcpServerEntry: path.join(
        this.#repoRoot,
        "dist",
        "plugin",
        "dist",
        "server.mjs",
      ),
    });
    await atomicWriteFile(path.join(this.codexHome, "config.toml"), toml, {
      mode: 0o600,
      dirMode: 0o700,
    });

    await this.#loadSessions();
  }

  async #loadSessions() {
    this.#sessions.clear();
    let raw;
    try {
      raw = await readFile(this.sessionsFile, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    try {
      const parsed = JSON.parse(raw);
      const chats = parsed?.chats;
      if (chats && typeof chats === "object") {
        for (const [chatId, entry] of Object.entries(chats)) {
          if (
            typeof entry?.threadId === "string" &&
            entry.threadId.length > 0
          ) {
            this.#sessions.set(chatId, {
              threadId: entry.threadId,
              toolVersion: entry.toolVersion,
              updatedAt:
                typeof entry.updatedAt === "string"
                  ? entry.updatedAt
                  : new Date().toISOString(),
            });
          }
        }
      }
    } catch {
      this.#logger(
        "[telegram] ignored unreadable sessions.json; starting fresh",
      );
    }
  }

  #saveSessions() {
    const run = this.#saveQueue
      .catch(() => {})
      .then(() => {
        const chats = {};
        for (const [chatId, entry] of this.#sessions) {
          chats[chatId] = {
            threadId: entry.threadId,
            toolVersion: entry.toolVersion,
            updatedAt: entry.updatedAt,
          };
        }
        return atomicWriteFile(
          this.sessionsFile,
          `${JSON.stringify({ version: 1, chats }, null, 2)}\n`,
          { mode: 0o600, dirMode: 0o700 },
        );
      });
    this.#saveQueue = run.catch(() => {});
    return run;
  }

  #buildChildEnv() {
    const childEnv = { ...this.#env, CODEX_HOME: this.codexHome };
    // Never expose Telegram bot credentials to codex app-server or MCP children.
    delete childEnv.TELEGRAM_BOT_TOKEN;
    delete childEnv.TELEGRAM_ALLOWED_USER_IDS;
    delete childEnv.SPRUT_TELEGRAM_ENV;
    return childEnv;
  }

  async #ensureClient() {
    if (this.#closed) {
      throw new CodexTransportError("CodexSessionManager is closed");
    }
    if (!this.#prepared) {
      await this.prepareEnvironment();
    }
    if (this.#client && !this.#client.closed) {
      return this.#client;
    }
    if (this.#startingClient) {
      return this.#startingClient;
    }

    const starting = (async () => {
      const client = new CodexAppServerClient({
        codexBin: this.#config.codexBin,
        cwd: this.workspaceDir,
        env: this.#buildChildEnv(),
        token: this.#config.token,
        logger: this.#logger,
        onExit: (exitedClient, error) => {
          if (this.#client === exitedClient) {
            this.#client = null;
          }
          if (!this.#closed) {
            this.#logger(`[telegram] ${error.message}`);
          }
        },
      });
      try {
        await client.initialize({ version: this.#packageVersion });
        this.#client = client;
        return client;
      } catch (error) {
        await client.close();
        throw error;
      }
    })();

    this.#startingClient = starting;
    try {
      return await starting;
    } finally {
      if (this.#startingClient === starting) {
        this.#startingClient = null;
      }
    }
  }

  #threadParams() {
    return {
      model: this.#config.codexModel,
      serviceTier: this.#config.codexServiceTier,
      cwd: this.workspaceDir,
      sandbox: "read-only",
      approvalPolicy: TELEGRAM_APPROVAL_POLICY,
      developerInstructions: this.#developerInstructions,
    };
  }

  #rememberThread(chatKey, threadId) {
    const updatedAt = new Date().toISOString();
    this.#sessions.set(chatKey, {
      threadId,
      toolVersion: REMOTE_TOOL_VERSION,
      updatedAt,
    });
    return this.#saveSessions();
  }

  // A message, a press on a remote and /new take turns with the chat's thread.
  // Codex gives show_remote only to a thread that starts with it: one begun
  // with none or an older one is not resumed, but replaced once.
  #ensureThread(client, chatKey) {
    return this.#enqueueChat(`thread:${chatKey}`, () =>
      this.#openThread(client, chatKey),
    );
  }

  async #openThread(client, chatKey) {
    const existing = this.#sessions.get(chatKey);
    if (existing?.toolVersion === REMOTE_TOOL_VERSION) {
      if (client.loadedThreads.has(existing.threadId)) {
        return existing.threadId;
      }
      try {
        const result = await client.request("thread/resume", {
          threadId: existing.threadId,
          ...this.#threadParams(),
        });
        const resolvedId = result?.thread?.id || existing.threadId;
        client.loadedThreads.add(resolvedId);
        await this.#rememberThread(chatKey, resolvedId);
        return resolvedId;
      } catch (error) {
        if (!(error instanceof CodexRpcError)) {
          throw error;
        }
        this.#logger(
          `[telegram] thread/resume failed for chat ${chatKey}, starting a fresh thread: ${error.message}`,
        );
      }
    }

    const result = await client.request("thread/start", {
      ...this.#threadParams(),
      dynamicTools: [REMOTE_TOOL],
    });
    const threadId = result?.thread?.id ?? result?.threadId ?? result?.id;
    if (typeof threadId !== "string" || threadId.length === 0) {
      throw new CodexTurnError("codex thread/start did not return a thread id");
    }
    client.loadedThreads.add(threadId);
    await this.#rememberThread(chatKey, threadId);
    return threadId;
  }

  #enqueueChat(chatKey, task) {
    const previous = this.#chatQueues.get(chatKey) ?? Promise.resolve();
    const run = previous.then(task);
    const tail = run
      .catch(() => {})
      .finally(() => {
        if (this.#chatQueues.get(chatKey) === tail) {
          this.#chatQueues.delete(chatKey);
        }
      });
    this.#chatQueues.set(chatKey, tail);
    return run;
  }

  // The app-server and the chat's thread loaded in it.
  async #ready(chatKey) {
    for (let isRetry = false; ; isRetry = true) {
      const client = await this.#ensureClient();
      try {
        return { client, threadId: await this.#ensureThread(client, chatKey) };
      } catch (error) {
        // App-server died while idle right before thread setup; respawn once.
        const isGone = error instanceof CodexTransportError && !this.#closed;
        if (isRetry || !isGone) throw error;
      }
    }
  }

  // Runs a sprut-agent tool without the model and beside its turns; resolves
  // to the tool's answer, a refusal as { error }.
  async callTool(chatId, tool, args) {
    const { client, threadId } = await this.#ready(String(chatId));
    const { structuredContent, content } = await client.request(
      "mcpServer/tool/call",
      { threadId, server: SPRUT_AGENT_MCP_SERVER, tool, arguments: args },
    );
    return structuredContent ?? JSON.parse(content[0].text);
  }

  // onQuestion(message, { signal }) puts a question of sprut-agent to the owner
  // and resolves to accept, decline or cancel; onTool(args) runs show_remote
  // and resolves to the text for the model; onUnfinished(text) gets the answers
  // that were ready when the turn failed.
  sendTurn(
    chatId,
    input,
    { onProgress, onQuestion, onTool, onUnfinished } = {},
  ) {
    const chatKey = String(chatId);
    return this.#enqueueChat(chatKey, async () => {
      const { client, threadId } = await this.#ready(chatKey);
      const reply = await client.runTurn({
        threadId,
        model: this.#config.codexModel,
        effort: this.#config.codexEffort,
        serviceTier: this.#config.codexServiceTier,
        input,
        timeoutMs: this.#config.turnTimeoutMs,
        interruptGraceMs: this.#interruptGraceMs,
        onProgress,
        onQuestion,
        onTool,
        onUnfinished,
      });
      await this.#rememberThread(chatKey, threadId);
      return reply;
    });
  }

  // What the owner writes while a turn runs goes into it, so the model hears it
  // before its next step; resolves to whether the turn took it.
  async steerTurn(chatId, input) {
    const { threadId } = this.#sessions.get(String(chatId)) ?? {};
    if (!threadId || !this.#client || this.#client.closed) return false;
    return this.#client.steerTurn(threadId, input);
  }

  // After the turns before it, and not while the thread is being opened.
  resetThread(chatId) {
    const chatKey = String(chatId);
    const reset = async () => {
      if (!this.#prepared) await this.prepareEnvironment();
      const { threadId } = this.#sessions.get(chatKey) ?? {};
      this.#client?.loadedThreads.delete(threadId);
      this.#sessions.delete(chatKey);
      await this.#saveSessions();
    };
    return this.#enqueueChat(chatKey, () =>
      this.#enqueueChat(`thread:${chatKey}`, reset),
    );
  }

  getStatus(chatId) {
    const chatKey = String(chatId);
    const session = this.#sessions.get(chatKey) ?? null;
    return {
      model: this.#config.codexModel,
      effort: this.#config.codexEffort,
      serviceTier: this.#config.codexServiceTier,
      hasActiveSession: Boolean(session?.threadId),
      sessionUpdatedAt: session?.updatedAt ?? null,
      appServerRunning: Boolean(this.#client && !this.#client.closed),
      startedAt: this.#startedAt,
    };
  }

  async close() {
    this.#closed = true;
    const pendingClient = this.#startingClient;
    if (pendingClient) {
      await pendingClient.catch(() => {});
    }
    const client = this.#client;
    this.#client = null;
    if (client) {
      await client.close();
    }
    await this.#saveQueue.catch(() => {});
  }
}

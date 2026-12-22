// Remotes: chat messages whose buttons work the home without the model. The
// model names the devices (show_remote); the code here picks the controls,
// reads the values and sends the commands through sprut-agent.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { atomicWriteFile } from "./config.mjs";
import { escapeHtmlAttr as esc } from "./format-html.mjs";

const MAX_ROWS = 12;
const MAX_REFS = 4;
const MAX_REMOTES = 50;
const MAX_NAME_CHARS = 60;
// Values older than this are read again before a press counts from them.
const FRESH_MS = 30_000;
// A lamp may report its new value a moment after sprut-agent has looked.
const CONFIRM_TRIES = 6;
const CONFIRM_EVERY_MS = 250;
const UNITS = { lux: "лк", arcdegrees: "°", W: "Вт", V: "В", kWh: "кВт·ч" };

export const REMOTE_TOOL = {
  type: "function",
  name: "show_remote",
  description:
    "Sends the owner a remote: a chat message with live values and buttons that work the home at once, without you. Use it when the owner asks for a remote, buttons or control of something («дай управление светом»), or keeps adjusting the same thing. One row is one device: refs of its characteristics from find_devices, On first, then what is adjusted (Brightness, TargetTemperature, a mode) and readings worth seeing beside. No colour (hue, saturation, colour temperature) unless asked: − and + suit it badly. A row with a scenario ref is a button that runs it. The bot picks the buttons and shows the values itself: do not list them in your reply.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Short, in Russian: «Гостиная»" },
      rows: {
        type: "array",
        minItems: 1,
        maxItems: MAX_ROWS,
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "In Russian: «Торшер»" },
            refs: {
              type: "array",
              minItems: 1,
              maxItems: MAX_REFS,
              items: { type: "string" },
              description: "Characteristics of one device, or one scenario",
            },
          },
          required: ["label", "refs"],
        },
      },
    },
    required: ["title", "rows"],
  },
};

const isScenario = (ref) => /\/scenario\/[^/]+$/.test(ref);
const homeRefOf = (ref) => /^spruthub:\/\/hub\/[^/]+/.exec(ref)?.[0];
const refsOf = ({ rows }) => rows.flatMap(({ refs }) => refs);

// The buttons of a characteristic, by what the hub says of it: [text, action,
// the value it asks for, whether that is so now].
function controlsOf({ type, capabilities, current_value: { value } }) {
  const { write, min, max, step, unit, valid_values: options } = capabilities;
  if (!write) return [];
  // Active is a switch in numbers: purifiers, valves, fans.
  if (typeof value === "boolean" || type === "Active") {
    const isOn = Boolean(value);
    const next = typeof value === "boolean" ? !isOn : Number(!isOn);
    return [[isOn ? "Вкл" : "Выкл", isOn ? "off" : "on", next, isOn]];
  }
  if (options?.length > 0) {
    if (options.length > 4) return [];
    return options.map((option, index) => [
      String(option.name ?? option.value),
      String(index),
      option.value,
      option.value === value,
    ]);
  }
  if (typeof value !== "number" || min === null || max === null) return [];
  const own = step > 0 ? step : 1;
  // A twentieth of the range is too much for heating: half a degree there.
  const least = { "%": 10, "°C": 0.5 }[unit] ?? (max - min) / 20;
  const by = Math.max(1, Math.ceil(least / own - 1e-9)) * own;
  const to = (wished) => {
    const onGrid = min + Math.round((wished - min) / own) * own;
    return Number(Math.min(max, Math.max(min, onGrid)).toFixed(4));
  };
  return [
    ["−", "-", to(value - by)],
    ["+", "+", to(value + by)],
  ];
}

function valueText({ capabilities, current_value: { value, enum: named } }) {
  if (named?.name) return named.name.toLowerCase();
  if (typeof value === "boolean") return value ? "да" : "нет";
  if (typeof value !== "number") {
    return String(value ?? "нет данных").slice(0, MAX_NAME_CHARS);
  }
  const unit = UNITS[capabilities.unit] ?? capabilities.unit ?? "";
  const number = value.toLocaleString("ru-RU", { maximumFractionDigits: 2 });
  return `${number}${unit && unit !== "°" ? "\u00a0" : ""}${unit}`;
}

// The whole look of a remote. A device with controls is a line of text with
// its buttons below; readings go to one table, scenarios to the last row.
function renderRemote({ id, title, rows, points, note }) {
  const button = ([text, action, , isOn], at) =>
    `<tg-button type="callback_data"${isOn ? ' style="success"' : ""} data="r:${id}:${at}:${esc(action)}">${esc(text)}</tg-button>`;
  // Three buttons fit a phone; four go two by two.
  const buttonRows = (buttons, size = buttons.length > 3 ? 2 : 3) =>
    buttons.length === 0
      ? ""
      : `<tg-button-row>${buttons.slice(0, size).join("")}</tg-button-row>${buttonRows(buttons.slice(size), size)}`;
  let devices = "";
  let readings = "";
  const last = [];
  let at = -1;
  for (const { label, refs } of rows) {
    const lines = [{ texts: [`<b>${esc(label)}</b>`], buttons: [] }];
    const values = [];
    for (const ref of refs) {
      at += 1;
      if (isScenario(ref)) {
        last.push(button([label, "run"], at));
        continue;
      }
      const point = points.get(ref);
      const isThere = point && point.available !== false;
      const controls = isThere ? controlsOf(point) : [];
      const value = isThere ? valueText(point) : "нет связи";
      values.push(value);
      const taken = lines.at(-1).buttons.length;
      if (taken > 0 && taken + controls.length > 3) {
        lines.push({ texts: [], buttons: [] });
      }
      const { texts, buttons } = lines.at(-1);
      buttons.push(...controls.map((control) => button(control, at)));
      // A switch says it all by itself.
      if (controls.length === 1) continue;
      const name = (point?.name ?? "").replace(/^./, (c) => c.toLowerCase());
      texts.push(esc(`${name}${/^-?\d/.test(value) ? "" : ":"} ${value}`));
    }
    if (lines.some(({ buttons }) => buttons.length > 0)) {
      for (const { texts, buttons } of lines) {
        devices += `<p>${texts.join(", ")}</p>${buttonRows(buttons)}`;
      }
    } else if (values.length > 0) {
      const text = esc([...new Set(values)].join(", "));
      readings += `<tr><td>${esc(label)}</td><td align="right">${text}</td></tr>`;
    }
  }
  last.push(button(["Обновить", "refresh"], 0));
  return `<h4>${esc(title)}</h4>${devices}${readings && `<table>${readings}</table>`}${note ? `<p><i>${esc(note)}</i></p>` : ""}${buttonRows(last, 2)}`;
}

export class Remotes {
  #file;
  #api;
  #callTool;
  #logger;
  #signal;
  #remotes = new Map();
  #saving = Promise.resolve();

  // callTool(chatId, tool, args) runs a sprut-agent tool without the model and
  // resolves to its answer, an error as { error }.
  constructor({ file, api, callTool, logger, signal }) {
    this.#file = file;
    this.#api = api;
    this.#callTool = callTool;
    this.#logger = logger;
    this.#signal = signal;
  }

  async load() {
    try {
      const { remotes } = JSON.parse(await readFile(this.#file, "utf8"));
      for (const saved of remotes) this.#remotes.set(saved.id, live(saved));
    } catch (error) {
      if (error?.code === "ENOENT") return;
      this.#logger("[telegram] ignored unreadable remotes.json");
    }
  }

  async #save() {
    const kept = [...this.#remotes].slice(-MAX_REMOTES);
    this.#remotes = new Map(kept);
    const remotes = kept.map(([, { id, chatId, title, rows }]) => ({
      id,
      chatId,
      title,
      rows,
    }));
    this.#saving = this.#saving
      .then(() =>
        atomicWriteFile(this.#file, JSON.stringify({ version: 1, remotes })),
      )
      .catch((error) => this.#logger(`[telegram] ${error?.message}`));
    await this.#saving;
  }

  // Answers the model's show_remote.
  async show(chatId, args) {
    const isWhole =
      args?.title?.trim?.() &&
      args.rows?.length > 0 &&
      args.rows.length <= MAX_ROWS &&
      args.rows.every(
        (row) =>
          row?.label?.trim?.() &&
          Array.isArray(row.refs) &&
          row.refs.length > 0 &&
          row.refs.length <= MAX_REFS,
      );
    if (!isWhole) {
      return {
        success: false,
        text: `Пульт не показан: нужны title и rows, от 1 до ${MAX_ROWS} строк, в каждой label и refs, от 1 до ${MAX_REFS} ссылок.`,
      };
    }
    const short = (text) => text.trim().slice(0, MAX_NAME_CHARS);
    const remote = live({
      id: randomBytes(8).toString("hex"),
      chatId,
      title: short(args.title),
      rows: args.rows.map(({ label, refs }) => ({ label: short(label), refs })),
    });
    const checks = remote.rows.flatMap(({ label, refs }) =>
      refs.map(async (ref) => {
        const { error, entity } = await this.#readPoint(remote, ref);
        const problem = error?.message ?? unfitFor(ref, entity);
        return problem && `«${label}», ${ref}: ${problem}`;
      }),
    );
    const problems = (await Promise.all(checks)).filter(Boolean);
    if (problems.length > 0) {
      return {
        success: false,
        text: `Пульт не показан. Исправь и вызови ещё раз:\n${problems.join("\n")}`,
      };
    }
    await this.#api.sendRichMessage(chatId, renderRemote(remote), {
      signal: this.#signal,
    });
    remote.readAt = Date.now();
    this.#remotes.set(remote.id, remote);
    await this.#save();
    return {
      success: true,
      text: "Пульт отправлен хозяину отдельным сообщением. Что в нём, он видит сам, не перечисляй.",
    };
  }

  // A press of the owner; chatId is their own chat, null for any other.
  // Presses of one remote go one after another, so that quick ones add up.
  async press({ id: queryId, data, message }, chatId) {
    const [, id, at, action] = data.split(":");
    const answer = (note) =>
      this.#api
        .answerCallbackQuery(queryId, note, { signal: this.#signal })
        .catch((error) => this.#logger(`[telegram] ${error?.message}`));
    const remote = this.#remotes.get(id);
    if (remote?.chatId !== chatId) {
      return answer("Этот пульт уже не действует, попроси новый.");
    }
    remote.waiting += 1;
    remote.queue = remote.queue.then(async () => {
      const isLast = () => remote.waiting === 1;
      try {
        remote.note = await this.#perform(remote, Number(at), action);
        if (isLast()) await this.#read(remote);
      } catch (error) {
        this.#logger(`[telegram] remote press failed: ${error?.message}`);
        remote.note = "Дом не ответил. Проверь чуть позже кнопкой «Обновить».";
      }
      // A query takes one answer, and until then the button itself shows that
      // it is at work: so only now, with the outcome known.
      await answer(remote.note);
      if (isLast() && !this.#signal.aborted) {
        this.#redraw(remote, message.message_id);
      }
      remote.waiting -= 1;
    });
    await remote.queue;
    await remote.edits;
  }

  // Does what a button says and resolves to what went wrong, if anything.
  async #perform(remote, at, action) {
    const ref = refsOf(remote)[at];
    const label = remote.rows.find(({ refs }) => refs.includes(ref))?.label;
    if (!label || action === "refresh") return undefined;
    const reason = `Пульт в чате: ${label}`;
    const call = (tool, args) => this.#callTool(remote.chatId, tool, args);
    const home_ref = homeRefOf(ref);
    if (isScenario(ref)) {
      const { change_ref, error } = await call("prepare_native_change", {
        home_ref,
        operation: "scenario_run",
        target_ref: ref,
        reason,
      });
      if (error?.code === "scenario_inactive") {
        return `${label}: сценарий выключен.`;
      }
      const run =
        change_ref && (await call("apply_native_change", { change_ref }));
      return run?.status === "applied"
        ? undefined
        : `${label}: сценарий не запустился.`;
    }
    if (Date.now() - remote.readAt > FRESH_MS) await this.#read(remote);
    const point = remote.points.get(ref);
    if (!point || point.available === false) return `${label}: нет связи.`;
    const control = controlsOf(point).find(([, name]) => name === action);
    if (!control) return undefined;
    const value = control[2];
    const { results } = await call("send_device_commands", {
      home_ref,
      commands: [{ target_ref: ref, value }],
      reason,
    });
    const status = results?.[0].status;
    if (status === "uncertain") {
      const note = await this.#confirm(remote, ref, value);
      if (note) return `${label}: ${note}.`;
    } else if (status !== "applied" && status !== "already_desired") {
      return `${label}: команда не прошла.`;
    }
    // What the next press in the queue counts from.
    remote.points.set(ref, { ...point, current_value: { value } });
    return undefined;
  }

  // Waits for a sent value to show; the next press waiting will tell as well.
  async #confirm(remote, ref, value) {
    for (
      let left = CONFIRM_TRIES;
      left > 0 && remote.waiting === 1;
      left -= 1
    ) {
      await sleep(CONFIRM_EVERY_MS, null, { signal: this.#signal });
      await this.#readPoint(remote, ref);
      const point = remote.points.get(ref);
      if (!point || point.available === false) return "нет связи";
      const now = point.current_value.value;
      // Bulbs round the percents they are given.
      const isClose =
        point.capabilities.unit === "%" && Math.abs(now - value) <= 2;
      if (now === value || isClose) return null;
    }
    return remote.waiting === 1 ? "хаб не подтвердил команду" : null;
  }

  async #readPoint(remote, ref) {
    const { error, entity } = await this.#callTool(
      remote.chatId,
      "get_entity",
      { entity_ref: ref },
    );
    if (entity) remote.points.set(ref, entity);
    else if (error?.code === "entity_not_found") remote.points.delete(ref);
    return { error, entity };
  }

  async #read(remote) {
    const refs = refsOf(remote).filter((ref) => !isScenario(ref));
    const read = await Promise.all(
      refs.map((ref) => this.#readPoint(remote, ref)),
    );
    const failed = read.find(
      ({ error }) => error && error.code !== "entity_not_found",
    );
    if (failed) throw new Error(failed.error.message);
    remote.readAt = Date.now();
  }

  // Edits go beside the presses, and only the latest look counts: Telegram
  // slows down a message edited too often.
  #redraw(remote, messageId) {
    const html = renderRemote(remote);
    remote.html = html;
    const edit = async () => {
      if (remote.html !== html) return;
      await this.#api.editRichMessage(remote.chatId, messageId, html, {
        signal: this.#signal,
      });
    };
    remote.edits = remote.edits
      .then(edit)
      .catch(async (error) => {
        if (!error?.retryAfterSeconds) throw error;
        await sleep(error.retryAfterSeconds * 1000, null, {
          signal: this.#signal,
        });
        await edit();
      })
      .catch((error) => this.#logger(`[telegram] ${error?.message}`));
  }
}

// Why a remote cannot have this ref, for the model.
function unfitFor(ref, entity) {
  if (isScenario(ref)) {
    return entity.active === false && "сценарий выключен, кнопка не сработает";
  }
  return (
    entity.kind !== "characteristic" &&
    `это ${entity.kind}, а нужна характеристика (On, Brightness) или сценарий`
  );
}

// A saved remote with what the bot keeps of it in memory: the characteristics
// as last read, the presses under way and the edits of its message.
function live(saved) {
  return {
    ...saved,
    points: new Map(),
    readAt: 0,
    note: undefined,
    waiting: 0,
    queue: Promise.resolve(),
    html: "",
    edits: Promise.resolve(),
  };
}

import { CATALOG_TEMPLATE_DELETE } from "./catalog-changes.mjs";
import {
  DASHBOARD_COLUMN_DELETE,
  DASHBOARD_DELETE,
} from "./dashboard-changes.mjs";
import { SCENARIO_DELETE } from "./scenario-delete.mjs";
import { sanitizeAgentOutput } from "./spruthub-client.mjs";
import {
  foundDependencies,
  hasDependencies,
  unreadDependencies,
  VIRTUAL_DEVICE_DELETE,
} from "./virtual-device.mjs";
import { WINDOW_BUTTON } from "./window-buttons.mjs";

// The question apply_native_change puts to the owner itself, through a client
// that can ask (SPRUT_CONFIRM_DELETIONS, set by the Telegram bot). The text is
// the server's, from the saved change: the model neither writes nor skips it.

const MAX_NAMES = 5;
const MAX_NAME_LENGTH = 60;

// The one rule of which changes wait for the owner's yes: the deletions that
// take something else with them or do not come back, and the window buttons
// marked requires_confirmation.
function needsOwner(change) {
  switch (change.kind) {
    case SCENARIO_DELETE:
      return Object.keys(change.dependencies ?? {}).length > 0;
    case VIRTUAL_DEVICE_DELETE:
      return hasDependencies(change.dependencies);
    case DASHBOARD_DELETE:
    case DASHBOARD_COLUMN_DELETE:
      return change.widget_count > 0;
    case CATALOG_TEMPLATE_DELETE:
    case WINDOW_BUTTON:
      return change.requires_confirmation === true;
    default:
      return false;
  }
}

// The question to ask before this change is applied, or null when it needs
// none, already has the owner's yes, or is done. secrets are the connection's.
export function ownerQuestion(change, secrets) {
  if (
    !needsOwner(change) ||
    change.owner_confirmed_at !== undefined ||
    ["applied", "restored"].includes(change.status)
  ) {
    return null;
  }
  // Hidden before the names are cut short: half a secret is not found.
  const lines = questionLines(sanitizeAgentOutput(change, secrets)).filter(
    Boolean,
  );
  // What goes, what it does to the rest, whether it comes back.
  return [lines[0], lines.slice(1, -1).join("\n"), lines.at(-1)]
    .filter(Boolean)
    .join("\n\n");
}

function questionLines(change) {
  const snapshot = change.baseline_snapshot;
  switch (change.kind) {
    case SCENARIO_DELETE:
      return scenarioLines(snapshot, change.dependencies);
    case VIRTUAL_DEVICE_DELETE:
      return [
        `Удалить виртуальное устройство ${placed(change.target_name, change.room_name)}?`,
        ...dependencyLines(change.dependencies),
        "Само устройство потом можно вернуть, эти связи нет.",
      ];
    case DASHBOARD_DELETE:
      return [
        `Удалить дашборд ${quoted(snapshot.name)}?`,
        `Вместе с ним ${widgetsGo(snapshot.columns, change.widget_count)}`,
        "Потом можно вернуть.",
      ];
    case DASHBOARD_COLUMN_DELETE:
      return [
        `Удалить колонку ${quoted(snapshot.name)} с дашборда ${quoted(change.dashboard_name)}?`,
        `Вместе с ней ${widgetsGo([snapshot], change.widget_count)}`,
        "Потом можно вернуть.",
      ];
    case CATALOG_TEMPLATE_DELETE: {
      const count = Math.max(
        change.device_count,
        change.linked_accessory_count,
      );
      return [
        `Удалить шаблон устройства ${quoted(
          [snapshot.manufacturer, snapshot.model].filter(Boolean).join(" ") ||
            change.target.file,
        )}?`,
        agree(
          "По нему работа{ет|ют} устройств{о|а:} %. После перезагрузки хаба или нового подключения он{о|и} мо{жет|гут} работать иначе.",
          count,
          nameList(change.linked_names ?? [], count),
        ),
        "Потом можно вернуть.",
      ];
    }
    default:
      return windowButtonLines(change);
  }
}

function scenarioLines(snapshot, uses) {
  return [
    `Удалить сценарий ${quoted(snapshot.name)}?`,
    say(
      uses.scenario_targets,
      "Его запуска{ет|ют} или переключа{ет|ют} сценари{й|и:} %. Эта часть в н{ём|их} перестанет работать.",
    ),
    say(uses.code_users, "Без него слома{ется|ются} сценари{й|и:} %."),
    uses.code_users_unknown &&
      "Какие сценарии сломаются без него, проверить не получилось.",
    say(uses.logic_assignments, "Перестанет работать на устройств{е|ах:} %."),
    uses.scenario_targets || uses.logic_assignments
      ? "Сам сценарий потом можно вернуть, эти связи нет."
      : "Потом можно вернуть.",
  ];
}

function windowButtonLines(change) {
  if (change.button_kind === "telegram_logout") {
    return [
      "Выйти из Telegram на хабе?",
      "Хаб перестанет присылать уведомления в Telegram, пока не войти снова.",
      "Отменить это потом нельзя, только войти заново.",
    ];
  }
  if (change.button_kind !== "physical_device_remove") {
    return [
      `Нажать на хабе кнопку ${quoted(change.target_name)}?`,
      "Отменить это потом нельзя.",
    ];
  }
  const device = change.device_remove;
  const linked = device.linked_accessories;
  const rooms = new Set(linked.map(({ room_name: room }) => room));
  const name = device.child_name ?? linked[0]?.name;
  const unread =
    device.linked_accessories_unconfirmed === true ||
    device.child_unread === true;
  return [
    `Удалить устройство ${placed(name, rooms.size === 1 && [...rooms][0])}?`,
    (linked.length > 1 || linked.some((entry) => entry.name !== name)) &&
      say(linked, "Вместе с ним уйд{ёт|ут:} %."),
    ...dependencyLines(device.dependencies),
    unread && "Хаб показал не всё, что связано с этим устройством.",
    !unread &&
      !foundDependencies(device.dependencies) &&
      Object.keys(unreadDependencies(device.dependencies)).length === 0 &&
      "Ни в сценариях, ни в связях его нет.",
    "Вернуть потом не получится, только подключать к хабу заново.",
  ];
}

// What refers to a device and is left without it.
function dependencyLines(dependencies) {
  const code = dependencies.code ?? [];
  // An id in a list of numbers may only coincide with this device's.
  const isGuess = ({ found_by: ways }) =>
    ways?.length > 0 && ways.every((way) => way === "accessory_id_list");
  const scenarios = [
    ...dependencies.scenarios,
    ...code.filter((entry) => !isGuess(entry)),
  ];
  const guesses = code.filter(isGuess);
  const linked = dependencies.links.flatMap(({ with: others }) => others);
  return [
    say(scenarios, "Перестан{ет|ут} с ним работать сценари{й|и:} %."),
    say(guesses, "Возможно, оно нужно и сценари{ю|ям:} %."),
    say(linked, "Пропадёт связь с устройств{ом|ами:} %."),
    say(dependencies.bridges, "Пропадёт из мост{а|ов:} %."),
    say(dependencies.logics, "Сним{ется|утся} логик{а|и:} %."),
    Object.keys(unreadDependencies(dependencies)).length > 0 &&
      "Часть сценариев или мостов проверить не получилось.",
  ];
}

function widgetsGo(columns, total) {
  const named = columns
    .flatMap(({ widgets }) => widgets.map(({ name }) => name))
    .filter((name) => name.trim() !== "");
  const isMixed = named.length > 0 && named.length < total;
  const rest = isMixed && named.length <= MAX_NAMES ? " без названия" : "";
  const list = nameList(named, total) + rest;
  return agree("уйд{ёт|ут} виджет{|ы:} %.", total, list);
}

// A name met twice is one thing named twice; a LOGIC's assignment is named by
// its device.
function say(entries = [], line) {
  const names = new Set(
    entries.map((entry) => entry.name ?? entry.accessory ?? entry.service),
  );
  return names.size > 0 && agree(line, names.size, nameList([...names]));
}

// {one|several} in a line follows the count, % is the names.
function agree(line, count, list) {
  return line
    .replace(/\{(.*?)\|(.*?)\}/g, count === 1 ? "$1" : "$2")
    .replace("%", () => list);
}

// The first names and how many more.
function nameList(names, total = names.length) {
  const shown = names.slice(0, MAX_NAMES).map(quoted);
  const rest = total - shown.length;
  if (shown.length === 0) return `${rest > 1 ? `${rest} ` : ""}без названия`;
  return `${shown.join(", ")}${rest > 0 ? ` и ещё ${rest}` : ""}`;
}

function placed(name, room) {
  return `${quoted(name)}${room ? ` в комнате ${quoted(room)}` : ""}`;
}

// A name is the hub's data: one short line that cannot pass for the text of
// the question around it.
function quoted(name) {
  const text = String(name ?? "")
    .replace(/[«»]/g, '"')
    .replace(/[\p{C}\p{Z}\s]+/gu, " ")
    .trim();
  const characters = [...text];
  if (characters.length === 0) return "без названия";
  return characters.length > MAX_NAME_LENGTH
    ? `«${characters.slice(0, MAX_NAME_LENGTH - 1).join("")}…»`
    : `«${text}»`;
}

// ---- What the agent is told ------------------------------------------------

// A prepared change that waits for the owner leads straight to apply: the
// question in words (tell_owner) would be a second one.
export function withApplyAsking({ tell_owner: _, ...result }) {
  return {
    ...result,
    owner_confirmation:
      "apply_native_change asks the owner itself, in a message of its own with buttons, and waits for the answer. Call it right away; do not ask in words first.",
  };
}

export function unconfirmedResult(result, action) {
  const declined = action === "decline";
  const answer = declined ? "answered no" : "did not answer in time";
  const isSent = result.native_write_sent && result.status !== "not_applied";
  return {
    ...result,
    owner_answer: declined ? "declined" : "none",
    message: isSent
      ? `The owner was asked and ${answer}, but another call had already sent this change to the hub: tell the owner what its status says.`
      : `The owner was asked and ${answer}. Nothing was sent to the hub. Do not apply this change again unless the owner asks for it anew.`,
  };
}

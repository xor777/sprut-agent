import { CATALOG_TEMPLATE_DELETE } from "./catalog-changes.mjs";
import {
  DASHBOARD_COLUMN_DELETE,
  DASHBOARD_DELETE,
} from "./dashboard-changes.mjs";
import { SCENARIO_DELETE } from "./scenario-delete.mjs";
import { redactSensitiveText } from "./spruthub-client.mjs";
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
// The statuses an apply may still write from.
const UNFINISHED = ["prepared", "not_applied", "applying", "uncertain"];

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
// none or already has the owner's yes.
export function ownerQuestion(change) {
  if (
    !needsOwner(change) ||
    change.owner_confirmed_at !== undefined ||
    !UNFINISHED.includes(change.status)
  ) {
    return null;
  }
  const lines = questionLines(change).filter(Boolean);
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
        `Вместе с ним уйдут виджеты: ${widgetList(snapshot.columns, change.widget_count)}.`,
        "Потом можно вернуть.",
      ];
    case DASHBOARD_COLUMN_DELETE:
      return [
        `Удалить с дашборда колонку ${quoted(snapshot.name)}?`,
        `Вместе с ней уйдут виджеты: ${widgetList([snapshot], change.widget_count)}.`,
        "Потом можно вернуть.",
      ];
    case CATALOG_TEMPLATE_DELETE:
      return [
        `Удалить шаблон устройства ${quoted(
          [snapshot.manufacturer, snapshot.model].filter(Boolean).join(" ") ||
            change.target.file,
        )}?`,
        `По нему работают устройства: ${nameList(
          change.linked_names ?? [],
          Math.max(change.device_count, change.linked_accessory_count),
        )}. После перезагрузки хаба или нового подключения они могут работать иначе.`,
        "Потом можно вернуть.",
      ];
    default:
      return windowButtonLines(change);
  }
}

function scenarioLines(snapshot, dependencies) {
  const {
    scenario_targets: targets,
    code_users: users,
    code_users_unknown: usersUnknown,
    logic_assignments: assignments,
  } = dependencies;
  return [
    `Удалить сценарий ${quoted(snapshot.name)}?`,
    targets &&
      `Его запускают или переключают сценарии: ${nameList(names(targets))}. Эта часть в них перестанет работать.`,
    users && `Без него сломаются сценарии: ${nameList(names(users))}.`,
    usersUnknown &&
      "Какие сценарии сломаются без него, проверить не получилось.",
    assignments &&
      `Перестанет работать на устройствах: ${nameList(
        assignments.map(({ accessory, service }) => accessory ?? service),
      )}.`,
    targets || assignments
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
    `Удалить устройство ${placed(name, rooms.size === 1 ? [...rooms][0] : null)}?`,
    (linked.length > 1 || linked.some((entry) => entry.name !== name)) &&
      `Вместе с ним уйдёт: ${nameList(names(linked))}.`,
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
    scenarios.length > 0 &&
      `Перестанут с ним работать сценарии: ${nameList(names(scenarios))}.`,
    guesses.length > 0 &&
      `Возможно, оно нужно и сценариям: ${nameList(names(guesses))}.`,
    linked.length > 0 &&
      `Пропадёт связь с устройствами: ${nameList(names(linked))}.`,
    dependencies.bridges.length > 0 &&
      `Пропадёт из мостов: ${nameList(names(dependencies.bridges))}.`,
    dependencies.logics.length > 0 &&
      `Снимется логика: ${nameList(names(dependencies.logics))}.`,
    Object.keys(unreadDependencies(dependencies)).length > 0 &&
      "Часть сценариев или мостов проверить не получилось.",
  ];
}

function widgetList(columns, total) {
  const widgets = columns.flatMap((column) => column.widgets);
  return nameList(
    names(widgets).filter((name) => name.trim() !== ""),
    total,
  );
}

function names(entries) {
  return entries.map(({ name }) => name);
}

// The first names and how many more. Without a total, a name met twice is one
// thing named twice.
function nameList(all, total) {
  const listed = total === undefined ? [...new Set(all)] : all;
  const count = total ?? listed.length;
  const shown = listed.slice(0, MAX_NAMES).map(quoted);
  if (shown.length === 0) return String(count);
  const rest = count - shown.length;
  return `${shown.join(", ")}${rest > 0 ? ` и ещё ${rest}` : ""}`;
}

function placed(name, room) {
  return room ? `${quoted(name)} (${plain(room)})` : quoted(name);
}

function quoted(name) {
  const text = plain(name);
  return text ? `«${text}»` : "без названия";
}

// A name is the hub's data: one short line that cannot pass for the text of
// the question around it.
function plain(name) {
  const text = redactSensitiveText(String(name ?? ""))
    .replace(/[«»]/g, '"')
    .replace(/[\p{C}\p{Z}\s]+/gu, " ")
    .trim();
  const characters = [...text];
  return characters.length > MAX_NAME_LENGTH
    ? `${characters.slice(0, MAX_NAME_LENGTH - 1).join("")}…`
    : text;
}

// ---- What the agent is told ------------------------------------------------

const ASKS_ITSELF =
  "apply_native_change asks the owner itself, in a message of its own with buttons, and waits for the answer. Call it right away; do not ask in words first.";

// A prepared change that waits for the owner leads straight to apply: the
// question in words (tell_owner) would be a second one.
export function withApplyAsking(result) {
  const { tell_owner: _, ...rest } = result;
  return { ...rest, owner_confirmation: ASKS_ITSELF };
}

// The deletion stopped by a new dependency leads to a new change, whose
// question names it.
export function withPrepareAsking(result) {
  return result.conflict_reason === "dependencies_changed" && result.next
    ? {
        ...result,
        message:
          "What depends on it changed since prepare, so nothing was deleted, and applying this change again never will. Prepare it again: apply_native_change of the new change asks the owner again, with what depends on it now. Do not ask in words.",
      }
    : result;
}

export function unconfirmedResult(result, action) {
  const declined = action === "decline";
  return {
    ...result,
    owner_answer: declined ? "declined" : "none",
    message: `${
      declined
        ? "The owner was asked and answered no."
        : "The owner was asked and did not answer: the question expired or was closed."
    } Nothing was sent to the hub. Do not apply this change again unless the owner asks for it anew.`,
  };
}

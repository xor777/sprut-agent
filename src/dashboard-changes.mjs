// Native SprutHub 3.0 dashboard write operations (0 new MCP tools):
// dashboard_create, dashboard_update, dashboard_delete,
// dashboard_column_create, dashboard_column_update, dashboard_column_delete,
// dashboard_widget_create, dashboard_widget_update, dashboard_widget_delete,
// dashboard_widget_move.
// Protocol verified live on SprutHub 3.0.0 rev 20131
// (research/protocol/2026-11-26-dashboards.md).
import { isDeepStrictEqual } from "node:util";
import {
  configuredHomeRef,
  dashboardColumnRef,
  dashboardRef,
  dashboardWidgetRef,
  isRecord,
  isUncertainWriteError,
  parseCharacteristicRef,
  parseConfiguredHomeRef,
  parseDashboardColumnRef,
  parseDashboardRef,
  parseDashboardWidgetRef,
  parseServiceRef,
  refuseRedactionMark,
  writeRejection,
} from "./change-refs.mjs";
import {
  candidateRefs,
  candidatesOf,
  changeApplicationTime,
  deleteCreated,
  finishUnknownCreate,
  finishUnread,
  finishWithoutEffect,
  forbidUnexpectedFields,
  forgetCandidates,
  inspectEntityNext,
  isAppliedAfter,
  isPendingApplyIntent,
  isPendingRestoreIntent,
  latestApplied,
  publicCandidates,
  recordUnknownCreate,
  settleApplyBeforeUndo,
  settleSentApply,
  settleSentUndo,
  unsettledWriteNext,
  writeChange,
} from "./change-write.mjs";
import {
  failedVerification,
  freshVerification,
  nativeIntentDirection,
} from "./native-values.mjs";
import {
  characteristicRef,
  redactSensitiveText,
  SprutHubError,
  serviceRef,
} from "./spruthub-client.mjs";

export const DASHBOARD_CREATE = "dashboard_create";
export const DASHBOARD_UPDATE = "dashboard_update";
export const DASHBOARD_DELETE = "dashboard_delete";
export const DASHBOARD_COLUMN_CREATE = "dashboard_column_create";
export const DASHBOARD_COLUMN_UPDATE = "dashboard_column_update";
export const DASHBOARD_COLUMN_DELETE = "dashboard_column_delete";
export const DASHBOARD_WIDGET_CREATE = "dashboard_widget_create";
export const DASHBOARD_WIDGET_UPDATE = "dashboard_widget_update";
export const DASHBOARD_WIDGET_DELETE = "dashboard_widget_delete";
export const DASHBOARD_WIDGET_MOVE = "dashboard_widget_move";

export const DASHBOARD_OPERATIONS = [
  DASHBOARD_CREATE,
  DASHBOARD_UPDATE,
  DASHBOARD_DELETE,
  DASHBOARD_COLUMN_CREATE,
  DASHBOARD_COLUMN_UPDATE,
  DASHBOARD_COLUMN_DELETE,
  DASHBOARD_WIDGET_CREATE,
  DASHBOARD_WIDGET_UPDATE,
  DASHBOARD_WIDGET_DELETE,
  DASHBOARD_WIDGET_MOVE,
];

const DASHBOARD_OPERATION_SET = new Set(DASHBOARD_OPERATIONS);
const DEFAULT_COLUMN_NAMES = ["Основная"];
export const DASHBOARD_HUB_NAME_MAX_LENGTH = 32;
const MAX_NAME_LENGTH = 120;
const MAX_COLUMNS = 20;
const MAX_ITEMS = 50;
const HISTORY_GROUPS = new Set(["MINUTE", "HOUR", "DAY"]);
const WIDGET_TYPES = [
  "characteristic",
  "service",
  "chart",
  "camera",
  "weather",
  "clock",
  "tile",
  "shortcut",
];
const WIDGET_TYPE_SET = new Set(WIDGET_TYPES);
const DEVICE_WIDGET_TYPES = new Set([
  "characteristic",
  "chart",
  "service",
  "camera",
]);
const DASHBOARD_NAME_RULE_NOTE =
  "SprutHub 3.0 truncates names to 32 chars and strips punctuation outside letters, digits, spaces, and - _ ' `.";
const HISTORY_MISSING_WARNING =
  "The History app («История») is not installed and running on this hub, so this chart widget will stay empty. Do not add empty chart widgets by default unless the owner explicitly asked for placeholders — prefer service widgets (with show_rooms: true) or characteristic widgets for live values, and tell the owner that History requires an external microSD/USB drive plus the History app.";
const CHART_DAY_GROUP_WARNING =
  "SprutHub 3.0's web UI maps chart history_group omitted -> 1 hour («Час»), MINUTE -> 24 hours («Сутки»), HOUR -> 1 week («Неделя»); DAY is unbound in the web UI and falls back to 1 hour («Час»).";
const TILE_UNRENDERED_WARNING =
  "SprutHub 3.0's current web UI does not render tile widgets (they are ignored by Column.vue). Use a service widget with show_rooms: true for tile grids.";
const WEATHER_PLACEHOLDER_WARNING =
  "SprutHub 3.0's current web UI renders weather widgets as a hardcoded placeholder («Москва, 21°, Облачно»).";

// Single source of truth for SprutHub 3.0.0 rev 20131 dashboard, column, and
// widget name normalization: trims & collapses whitespace, strips characters
// outside Unicode letters, digits, spaces, and - _ ' `, trims edges, and takes
// the first 32 Unicode code points. Accepts both the raw 32-code-point slice
// and the trimEnd() form (plus collapsed-space variants) so a trailing space at
// code point #32 never triggers a false conflict.
function hubNormalizedDashboardNameVariants(name) {
  if (typeof name !== "string") return [];
  const primaryCleaned = name
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[^\p{L}\p{N}\s\-_'`]/gu, "")
    .trim();
  const primaryCut = [...primaryCleaned]
    .slice(0, DASHBOARD_HUB_NAME_MAX_LENGTH)
    .join("");
  const collapsedCleaned = name
    .replace(/[^\p{L}\p{N}\s\-_'`]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  const collapsedCut = [...collapsedCleaned]
    .slice(0, DASHBOARD_HUB_NAME_MAX_LENGTH)
    .join("");
  return [
    primaryCut.trimEnd(),
    primaryCut,
    collapsedCut.trimEnd(),
    collapsedCut,
  ];
}

export function predictSprutHubDashboardName(name) {
  if (typeof name !== "string") return "";
  return hubNormalizedDashboardNameVariants(name)[0];
}

export function isHubNormalizedDashboardName(requested, observed) {
  if (typeof requested !== "string" || typeof observed !== "string") {
    return false;
  }
  if (observed === requested) return false;
  return hubNormalizedDashboardNameVariants(requested).includes(observed);
}

function matchesDashboardName(requested, observed) {
  return (
    observed === requested || isHubNormalizedDashboardName(requested, observed)
  );
}

function nameNormalizationWarning(label, name) {
  const predicted = predictSprutHubDashboardName(name);
  if (predicted === name) return null;
  const shownStored = predicted === "" ? '"" (empty)' : `«${predicted}»`;
  return `SprutHub 3.0 truncates ${label} to ${DASHBOARD_HUB_NAME_MAX_LENGTH} chars and strips punctuation outside letters, digits, spaces, and - _ ' \`; expected stored name: ${shownStored}.`;
}

function duplicateCharacteristicWarning(
  repeatedTypes,
  widgetType = "characteristic",
) {
  const typesList = repeatedTypes.join(", ");
  if (widgetType === "chart") {
    return `SprutHub 3.0 chart widgets label each stacked graph header only by characteristic name and current value (without device or room), so repeating ${typesList} across multiple devices produces identical unreadable graph headers. Prefer one chart widget per device with device and room in widget.name.`;
  }
  return `SprutHub 3.0 characteristic widgets render form-control rows labeled only by characteristic name (without device or room), so repeating ${typesList} across multiple devices produces identical unreadable rows. For sensor/meter tiles across rooms, prefer a service widget with show_rooms: true (3-column tile grid with icon, value, service name, and room); for direct controls, prefer one characteristic widget per device with device and room in widget.name.`;
}

function warningRecordFields(warnings, historyAppMissing = false) {
  const list = (warnings ?? []).filter(
    (entry) => typeof entry === "string" && entry.length > 0,
  );
  return {
    ...(historyAppMissing === true ? { history_app_missing: true } : {}),
    ...(list.length > 0
      ? {
          warning: list.join(" "),
          warnings: list,
        }
      : {}),
  };
}

export function isDashboardChangeKind(kind) {
  return DASHBOARD_OPERATION_SET.has(kind);
}

export function dashboardHubStepsSent(change, direction) {
  if (!isDashboardChangeKind(change?.kind)) return false;
  if (direction === "apply" && change.status === "applied") return false;
  const createdBy =
    direction === "apply"
      ? (change.created_dashboard_id ??
        change.created_column_id ??
        change.created_widget_id)
      : (change.recreated_dashboard_id ??
        change.recreated_column_id ??
        change.recreated_widget_id);
  return (
    createdBy !== undefined ||
    (["applying", "restoring", "uncertain"].includes(change.status) &&
      nativeIntentDirection(change) === direction)
  );
}

// Compact contracts (each well under INLINE_CONTRACT_MAX_BYTES = 4096 B) so
// prepare_native_change attaches them inline on caller field errors.
export function dashboardContract(operation) {
  switch (operation) {
    case DASHBOARD_CREATE:
      return {
        write: "dashboard.create({name}) + dashboardColumn.create per column",
        fields: {
          target_ref: "home_ref",
          name: {
            required: true,
            min_length: 1,
            max_length: MAX_NAME_LENGTH,
            hub_max_length: DASHBOARD_HUB_NAME_MAX_LENGTH,
            note: DASHBOARD_NAME_RULE_NOTE,
          },
          column_names: {
            optional: true,
            max_items: MAX_COLUMNS,
            default: DEFAULT_COLUMN_NAMES,
            note: "column.name is not rendered on the dashboard view (only dashboard.name and widget.name show; omitting widget.name hides the widget header). Columns are 350px wide: 1 swipe screen on phones (<720px), 2-4 side-by-side on tablet/desktop. Default to 1 column for phone-first dashboards; pass [] for 0 columns.",
          },
          reason: "required",
        },
        restore:
          "deletes the created dashboard only while its name and empty created columns are unchanged (refuses dashboard_not_empty / dashboard_changed_since).",
        restore_supported: true,
      };
    case DASHBOARD_UPDATE:
      return {
        write: "dashboard.update({id,name})",
        fields: {
          target_ref: "dashboard_ref",
          name: {
            required: true,
            min_length: 1,
            max_length: MAX_NAME_LENGTH,
            hub_max_length: DASHBOARD_HUB_NAME_MAX_LENGTH,
            note: DASHBOARD_NAME_RULE_NOTE,
          },
          reason: "required",
        },
        restore:
          "restores the previous dashboard name while live state matches the applied snapshot.",
        restore_supported: true,
      };
    case DASHBOARD_DELETE:
      return {
        write: "dashboard.delete({id})",
        fields: { target_ref: "dashboard_ref", reason: "required" },
        confirmation:
          "if widget_count > 0, prepare returns tell_owner with no next call until owner confirms.",
        restore:
          "recreates dashboard, columns and widgets under a new dashboard ID, skipping widgets whose devices or shortcut dashboards no longer exist (reported in skipped_widgets), and puts it back into the shortcuts of other dashboards that the hub took it out of, except those changed since (reported in skipped_shortcuts).",
        restore_supported: true,
      };
    case DASHBOARD_COLUMN_CREATE:
      return {
        write: "dashboardColumn.create({dashboardId,name?})",
        fields: {
          target_ref: "dashboard_ref",
          name: {
            optional: true,
            max_length: MAX_NAME_LENGTH,
            hub_max_length: DASHBOARD_HUB_NAME_MAX_LENGTH,
            note: `column.name is not rendered on the dashboard view (only dashboard.name and widget.name show). Columns are 350px wide (1 swipe screen on phones <720px, 2-4 side-by-side on tablet/desktop). ${DASHBOARD_NAME_RULE_NOTE}`,
          },
          reason: "required",
        },
        restore:
          "deletes the created column only while its name is unchanged and it has 0 widgets (refuses column_not_empty).",
        restore_supported: true,
      };
    case DASHBOARD_COLUMN_UPDATE:
      return {
        write: "dashboardColumn.update({dashboardId,id,name})",
        fields: {
          target_ref: "dashboard_column_ref",
          name: {
            required: true,
            max_length: MAX_NAME_LENGTH,
            hub_max_length: DASHBOARD_HUB_NAME_MAX_LENGTH,
            note: `column.name is not rendered on the dashboard view (only dashboard.name and widget.name show). Columns are 350px wide (1 swipe screen on phones <720px, 2-4 side-by-side on tablet/desktop). ${DASHBOARD_NAME_RULE_NOTE}`,
          },
          reason: "required",
        },
        restore:
          "restores the previous column name while live state matches the applied snapshot.",
        restore_supported: true,
      };
    case DASHBOARD_COLUMN_DELETE:
      return {
        write: "dashboardColumn.delete({dashboardId,id})",
        fields: { target_ref: "dashboard_column_ref", reason: "required" },
        confirmation:
          "cascades widgets in the column; if widget_count > 0, prepare returns tell_owner with no next call.",
        restore:
          "recreates column and widgets if the parent dashboard still exists (refuses dashboard_missing), skipping widgets whose devices or shortcut dashboards are gone.",
        restore_supported: true,
      };
    case DASHBOARD_WIDGET_CREATE:
    case DASHBOARD_WIDGET_UPDATE:
      return {
        write:
          operation === DASHBOARD_WIDGET_CREATE
            ? "dashboardWidget.create({dashboardId,columnId,name?,<kind>})"
            : "dashboardWidget.update({dashboardId,id,name?,<kind>})",
        fields: {
          target_ref:
            operation === DASHBOARD_WIDGET_CREATE
              ? "dashboard_column_ref"
              : "dashboard_widget_ref",
          widget: {
            required: true,
            name: {
              optional: true,
              max_length: MAX_NAME_LENGTH,
              hub_max_length: DASHBOARD_HUB_NAME_MAX_LENGTH,
              note: `Put widget title in widget.name, not top-level name; omitting widget.name hides the widget header cleanly. ${DASHBOARD_NAME_RULE_NOTE}`,
            },
            types: {
              service:
                "item_refs: service refs (1..50), optional show_rooms (boolean). 3-column tile grid (icon, value+unit, service name, room when show_rooms=true) for BOTH controls AND sensors/meters (tile span via service_grid).",
              characteristic:
                "item_refs: characteristic refs (1..50). Form-control rows labeled only by characteristic name (no device/room): best for direct controls of one device, not multi-device sensor grids.",
              chart:
                "item_refs: characteristic refs (1..50), optional history_group (omitted=1h Hour, MINUTE=24h Day, HOUR=7d Week; DAY falls back to 1h in 3.0 web UI). Stacked per-item graphs showing only characteristic name + value (1 chart per device for same metric). Requires running History app + microSD/USB.",
              shortcut:
                "shortcut_ids: existing dashboard IDs (1..50). Navigation menu linking to other dashboards with automatic Back history (not hub scenes/scenarios).",
              camera:
                "item_refs: service refs (1..50). Live camera stream cards.",
              clock:
                "no extra fields. Live clock + sunrise/sunset timeline (hardcoded to Europe/Moscow in 3.0 UI).",
              tile: "no extra fields. Not rendered by SprutHub 3.0 web UI (use service widget with show_rooms: true).",
              weather:
                "no extra fields. Hardcoded placeholder («Москва, 21°, Облачно») in SprutHub 3.0 web UI.",
            },
          },
          reason: "required",
        },
        restore:
          operation === DASHBOARD_WIDGET_CREATE
            ? "deletes the created widget while live state matches the applied snapshot."
            : "restores the previous widget payload while live state matches the applied snapshot.",
        restore_supported: true,
      };
    case DASHBOARD_WIDGET_DELETE:
      return {
        write: "dashboardWidget.delete({dashboardId,id})",
        fields: { target_ref: "dashboard_widget_ref", reason: "required" },
        restore:
          "recreates the widget in the same column if dashboard, column and referenced devices or shortcut dashboards still exist.",
        restore_supported: true,
      };
    case DASHBOARD_WIDGET_MOVE:
      return {
        write:
          "dashboardWidget.orders({orders: [{dashboardId,columnId,id,order}, ...]}) for all widgets in affected columns",
        fields: {
          target_ref: "dashboard_widget_ref",
          column_ref: {
            optional: true,
            note: "Destination dashboard_column_ref on the same dashboard; omit to reorder within current column.",
          },
          position: {
            optional: true,
            note: "0-based target index in destination column (required when staying in the same column; defaults to end when moving across columns).",
          },
          reason: "required",
        },
        restore:
          "restores original column membership and orders for all affected columns while live layout matches the applied layout.",
        restore_supported: true,
      };
    default:
      return null;
  }
}

// ---- Snapshots & equality --------------------------------------------------

function widgetSnapshot(widget) {
  return {
    dashboard_id: widget.dashboardId,
    column_id: widget.columnId,
    id: widget.id,
    name: typeof widget.name === "string" ? widget.name : "",
    order: widget.order ?? 0,
    type: widget.type,
    payload: canonicalWidgetPayload(widget.type, widget.payload),
  };
}

function columnSnapshot(column) {
  return {
    dashboard_id: column.dashboardId,
    id: column.id,
    name: typeof column.name === "string" ? column.name : "",
    order: column.order ?? 0,
    widgets: (column.widgets ?? []).map(widgetSnapshot),
  };
}

function dashboardSnapshot(dashboard) {
  return {
    id: dashboard.id,
    name: typeof dashboard.name === "string" ? dashboard.name : "",
    order: dashboard.order ?? 0,
    columns: (dashboard.columns ?? []).map(columnSnapshot),
  };
}

function canonicalWidgetPayload(type, raw = {}) {
  const payload = isRecord(raw) ? raw : {};
  if (type === "characteristic") {
    return {
      items: (payload.items ?? []).map(({ aId, sId, cId }) => ({
        aId,
        sId,
        cId,
      })),
    };
  }
  if (type === "chart") {
    return {
      items: (payload.items ?? []).map(({ aId, sId, cId }) => ({
        aId,
        sId,
        cId,
      })),
      ...(payload.group !== undefined ? { group: payload.group } : {}),
    };
  }
  if (type === "service") {
    return {
      items: (payload.items ?? []).map(({ aId, sId }) => ({ aId, sId })),
      ...(typeof payload.showRooms === "boolean"
        ? { showRooms: payload.showRooms }
        : {}),
    };
  }
  if (type === "camera") {
    return {
      items: (payload.items ?? []).map(({ aId, sId }) => ({ aId, sId })),
    };
  }
  if (type === "shortcut") {
    return {
      items: (payload.items ?? []).map(({ id }) => ({ id })),
    };
  }
  return {};
}

function widgetNeedsHomeCatalog(widget) {
  return (
    DEVICE_WIDGET_TYPES.has(widget?.type) &&
    Array.isArray(widget.payload?.items) &&
    widget.payload.items.length > 0
  );
}

function widgetNeedsDashboardList(widget) {
  return (
    widget?.type === "shortcut" &&
    Array.isArray(widget.payload?.items) &&
    widget.payload.items.length > 0
  );
}

function sameWidgetPayloadAndType(left, right) {
  if (!left || !right) return false;
  return (
    left.type === right.type &&
    isDeepStrictEqual(
      canonicalWidgetPayload(left.type, left.payload),
      canonicalWidgetPayload(right.type, right.payload),
    )
  );
}

function sameWidgetContent(left, right, { allowNormalizedName = false } = {}) {
  if (!sameWidgetPayloadAndType(left, right)) return false;
  const leftName = left.name ?? "";
  const rightName = right.name ?? "";
  if (leftName === rightName) return true;
  return (
    allowNormalizedName && isHubNormalizedDashboardName(rightName, leftName)
  );
}

function sortColumnWidgets(widgets = []) {
  return [...widgets].sort(
    (left, right) =>
      (left.order ?? 0) - (right.order ?? 0) || left.id - right.id,
  );
}

function columnLayoutEntries(column) {
  return sortColumnWidgets(column.widgets).map((widget) => ({
    id: widget.id,
    order: widget.order ?? 0,
  }));
}

function sameColumnsLayout(dashboard, expectedColumns) {
  if (!dashboard || !Array.isArray(expectedColumns)) return false;
  return expectedColumns.every(({ column_id: columnId, widgets }) => {
    const liveColumn = dashboard.columns.find(({ id }) => id === columnId);
    if (!liveColumn) return false;
    return isDeepStrictEqual(columnLayoutEntries(liveColumn), widgets);
  });
}

function sameColumnStructure(left, right) {
  if (!left || !right) return false;
  if ((left.name ?? "") !== (right.name ?? "")) return false;
  const leftWidgets = left.widgets ?? [];
  const rightWidgets = right.widgets ?? [];
  if (leftWidgets.length !== rightWidgets.length) return false;
  return leftWidgets.every(
    (widget, index) =>
      widget.id === rightWidgets[index].id &&
      sameWidgetContent(widget, rightWidgets[index]),
  );
}

function sameDashboardStructure(left, right) {
  if (!left || !right) return false;
  if ((left.name ?? "") !== (right.name ?? "")) return false;
  const leftCols = left.columns ?? [];
  const rightCols = right.columns ?? [];
  if (leftCols.length !== rightCols.length) return false;
  return leftCols.every(
    (column, index) =>
      column.id === rightCols[index].id &&
      sameColumnStructure(column, rightCols[index]),
  );
}

// ---- Validation helpers ----------------------------------------------------

const WIDGET_NAME_HINT = {
  name: "Put the widget title in widget.name, not top-level name.",
};

function validateRequiredName(value, operation) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SprutHubError(
      "name_required",
      `A non-empty name is required for ${operation}.`,
      "prepare_native_change",
    );
  }
  refuseRedactionMark(value, "name");
  if ([...value].length > MAX_NAME_LENGTH) {
    throw new SprutHubError(
      "name_too_long",
      `name must be at most ${MAX_NAME_LENGTH} characters.`,
      "prepare_native_change",
    );
  }
  if (predictSprutHubDashboardName(value) === "") {
    throw new SprutHubError(
      "invalid_native_value",
      "name would become empty on SprutHub 3.0 because it strips punctuation outside letters, digits, spaces, and - _ ' `.",
      "prepare_native_change",
    );
  }
  return value;
}

function validateOptionalColumnName(value, { required = false } = {}) {
  if (value === undefined) {
    if (required) {
      throw new SprutHubError(
        "name_required",
        "name is required for dashboard_column_update.",
        "prepare_native_change",
      );
    }
    return undefined;
  }
  if (typeof value !== "string") {
    throw new SprutHubError(
      "invalid_native_value",
      "Column name must be a string.",
      "prepare_native_change",
    );
  }
  refuseRedactionMark(value, "name");
  if ([...value].length > MAX_NAME_LENGTH) {
    throw new SprutHubError(
      "name_too_long",
      `Column name must be at most ${MAX_NAME_LENGTH} characters.`,
      "prepare_native_change",
    );
  }
  if (
    required &&
    value.length > 0 &&
    predictSprutHubDashboardName(value) === ""
  ) {
    throw new SprutHubError(
      "invalid_native_value",
      "Column name would become empty on SprutHub 3.0 because it strips punctuation outside letters, digits, spaces, and - _ ' `.",
      "prepare_native_change",
    );
  }
  return value;
}

function validateColumnNames(raw) {
  if (raw === undefined) return [...DEFAULT_COLUMN_NAMES];
  if (!Array.isArray(raw)) {
    throw new SprutHubError(
      "invalid_native_value",
      "column_names must be an array of strings.",
    );
  }
  if (raw.length > MAX_COLUMNS) {
    throw new SprutHubError(
      "invalid_native_value",
      `column_names accepts at most ${MAX_COLUMNS} columns.`,
    );
  }
  return raw.map((name) => {
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new SprutHubError(
        "invalid_native_value",
        "Every entry in column_names must be a non-empty string.",
      );
    }
    refuseRedactionMark(name, "column_names");
    if ([...name].length > MAX_NAME_LENGTH) {
      throw new SprutHubError(
        "name_too_long",
        `Every column name must be at most ${MAX_NAME_LENGTH} characters.`,
      );
    }
    if (predictSprutHubDashboardName(name) === "") {
      throw new SprutHubError(
        "invalid_native_value",
        "A column_names entry would become empty on SprutHub 3.0 because it strips punctuation outside letters, digits, spaces, and - _ ' `.",
      );
    }
    return name;
  });
}

async function resolveHomeCatalog(client, serial, { refresh = false } = {}) {
  const deadline = Date.now() + client.timeoutMs;
  const { catalog } = await client.homeCatalog(serial, deadline, { refresh });
  return catalog;
}

async function verifyCharacteristicExists(client, catalog, target, rawRef) {
  let accessory = catalog.byId.get(target.aId) ?? null;
  if (!accessory) {
    accessory = await client.getAccessoryOrNull(target.aId);
  }
  const service = accessory?.services?.find(({ sId }) => sId === target.sId);
  const characteristic = service?.characteristics?.find(
    ({ cId }) => cId === target.cId,
  );
  if (!characteristic) {
    throw new SprutHubError(
      "entity_not_found",
      `Characteristic ${rawRef} was not found on the hub.`,
      "find_devices",
    );
  }
  return characteristic;
}

async function verifyServiceExists(client, catalog, target, rawRef) {
  let accessory = catalog.byId.get(target.aId) ?? null;
  if (!accessory) {
    accessory = await client.getAccessoryOrNull(target.aId);
  }
  const service = accessory?.services?.find(({ sId }) => sId === target.sId);
  if (!service) {
    throw new SprutHubError(
      "entity_not_found",
      `Service ${rawRef} was not found on the hub.`,
      "find_devices",
    );
  }
}

function findMissingWidgetRefs(catalog, homeRef, widget, dashboardIds = null) {
  const missing = [];
  if (catalog && widgetNeedsHomeCatalog(widget)) {
    if (widget.type === "characteristic" || widget.type === "chart") {
      for (const item of widget.payload?.items ?? []) {
        const accessory = catalog.byId.get(item.aId);
        const service = accessory?.services?.find(
          ({ sId }) => sId === item.sId,
        );
        const characteristic = service?.characteristics?.find(
          ({ cId }) => cId === item.cId,
        );
        if (!characteristic) {
          missing.push(
            `${homeRef}/accessory/${item.aId}/service/${item.sId}/characteristic/${item.cId}`,
          );
        }
      }
    } else if (widget.type === "service" || widget.type === "camera") {
      for (const item of widget.payload?.items ?? []) {
        const accessory = catalog.byId.get(item.aId);
        const service = accessory?.services?.find(
          ({ sId }) => sId === item.sId,
        );
        if (!service) {
          missing.push(`${homeRef}/accessory/${item.aId}/service/${item.sId}`);
        }
      }
    }
  }
  if (dashboardIds && widgetNeedsDashboardList(widget)) {
    const seen = new Set();
    for (const item of widget.payload?.items ?? []) {
      if (!dashboardIds.has(item.id) && !seen.has(item.id)) {
        seen.add(item.id);
        missing.push(`${homeRef}/dashboard/${item.id}`);
      }
    }
  }
  return missing;
}

async function findMissingLiveWidgetRefs(
  ctx,
  homeRef,
  widget,
  { refreshCatalog = false } = {},
) {
  const catalog = widgetNeedsHomeCatalog(widget)
    ? await resolveHomeCatalog(ctx.client, ctx.hubSerial, {
        refresh: refreshCatalog,
      })
    : null;
  const dashboardIds = widgetNeedsDashboardList(widget)
    ? new Set((await ctx.client.listDashboards()).map(({ id }) => id))
    : null;
  return findMissingWidgetRefs(catalog, homeRef, widget, dashboardIds);
}

function isHistoryExtension(extension) {
  const type = String(extension?.type ?? "").toLowerCase();
  const key = String(extension?.key ?? "").toLowerCase();
  const index = String(extension?.index ?? "").toLowerCase();
  return (
    type === "history" ||
    key.endsWith(":history") ||
    key.includes(":history_") ||
    index === "history" ||
    index.startsWith("history_")
  );
}

async function checkHistoryApp(client, serial) {
  const deadline = Date.now() + client.timeoutMs;
  const { extensions } = await client.nativeExtensions(serial, deadline);
  const running = extensions.some(
    (extension) =>
      isHistoryExtension(extension) &&
      extension.enabled === true &&
      extension.state === "LOADED",
  );
  return running
    ? { history_app_missing: false }
    : { history_app_missing: true, warning: HISTORY_MISSING_WARNING };
}

function forbidWidgetKeys(widget, forbidden, type) {
  for (const key of forbidden) {
    if (widget[key] !== undefined) {
      throw new SprutHubError(
        "invalid_native_value",
        `${key} is not allowed on a ${type} dashboard widget.`,
      );
    }
  }
}

async function validateAndBuildWidget(client, serial, rawWidget, fallbackName) {
  if (!isRecord(rawWidget)) {
    throw new SprutHubError(
      "invalid_native_change",
      "widget object is required for dashboard widget operations.",
    );
  }
  const type = rawWidget.type;
  if (typeof type !== "string" || !WIDGET_TYPE_SET.has(type)) {
    throw new SprutHubError(
      "invalid_native_value",
      `widget.type must be one of: ${WIDGET_TYPES.join(", ")}.`,
    );
  }
  let name = fallbackName;
  if (rawWidget.name !== undefined) {
    if (typeof rawWidget.name !== "string") {
      throw new SprutHubError(
        "invalid_native_value",
        "widget.name must be a string.",
      );
    }
    refuseRedactionMark(rawWidget.name, "widget.name");
    if ([...rawWidget.name].length > MAX_NAME_LENGTH) {
      throw new SprutHubError(
        "name_too_long",
        `widget.name must be at most ${MAX_NAME_LENGTH} characters.`,
      );
    }
    name = rawWidget.name;
  }

  const warnings = [];
  if (typeof name === "string" && name.length > 0) {
    const nameWarning = nameNormalizationWarning("widget.name", name);
    if (nameWarning) warnings.push(nameWarning);
  }

  let payload;
  if (type === "characteristic") {
    forbidWidgetKeys(
      rawWidget,
      ["show_rooms", "history_group", "shortcut_ids"],
      type,
    );
    const { items, repeatedTypes } = await parseAndVerifyCharacteristicRefs(
      client,
      serial,
      rawWidget.item_refs,
      type,
    );
    if (repeatedTypes.length > 0) {
      warnings.push(
        duplicateCharacteristicWarning(repeatedTypes, "characteristic"),
      );
    }
    payload = { items };
  } else if (type === "chart") {
    forbidWidgetKeys(rawWidget, ["show_rooms", "shortcut_ids"], type);
    const { items, repeatedTypes } = await parseAndVerifyCharacteristicRefs(
      client,
      serial,
      rawWidget.item_refs,
      type,
    );
    if (
      rawWidget.history_group !== undefined &&
      !HISTORY_GROUPS.has(rawWidget.history_group)
    ) {
      throw new SprutHubError(
        "invalid_native_value",
        "widget.history_group must be MINUTE, HOUR, or DAY.",
      );
    }
    if (repeatedTypes.length > 0) {
      warnings.push(duplicateCharacteristicWarning(repeatedTypes, "chart"));
    }
    if (rawWidget.history_group === "DAY") {
      warnings.push(CHART_DAY_GROUP_WARNING);
    }
    payload = {
      items,
      ...(rawWidget.history_group !== undefined
        ? { group: rawWidget.history_group }
        : {}),
    };
  } else if (type === "service") {
    forbidWidgetKeys(rawWidget, ["history_group", "shortcut_ids"], type);
    const items = await parseAndVerifyServiceRefs(
      client,
      serial,
      rawWidget.item_refs,
      type,
    );
    if (
      rawWidget.show_rooms !== undefined &&
      typeof rawWidget.show_rooms !== "boolean"
    ) {
      throw new SprutHubError(
        "invalid_native_value",
        "widget.show_rooms must be a boolean.",
      );
    }
    payload = {
      items,
      ...(rawWidget.show_rooms !== undefined
        ? { showRooms: rawWidget.show_rooms }
        : {}),
    };
  } else if (type === "camera") {
    forbidWidgetKeys(
      rawWidget,
      ["show_rooms", "history_group", "shortcut_ids"],
      type,
    );
    const items = await parseAndVerifyServiceRefs(
      client,
      serial,
      rawWidget.item_refs,
      type,
    );
    payload = { items };
  } else if (type === "shortcut") {
    forbidWidgetKeys(
      rawWidget,
      ["item_refs", "show_rooms", "history_group"],
      type,
    );
    if (
      !Array.isArray(rawWidget.shortcut_ids) ||
      rawWidget.shortcut_ids.length === 0 ||
      rawWidget.shortcut_ids.length > MAX_ITEMS ||
      !rawWidget.shortcut_ids.every((id) => Number.isSafeInteger(id) && id > 0)
    ) {
      throw new SprutHubError(
        "invalid_native_value",
        `widget.shortcut_ids must be a non-empty array of positive integers (max ${MAX_ITEMS}) for shortcut widgets.`,
      );
    }
    if (
      new Set(rawWidget.shortcut_ids).size !== rawWidget.shortcut_ids.length
    ) {
      throw new SprutHubError(
        "invalid_native_value",
        "widget.shortcut_ids must not contain duplicate dashboard IDs.",
      );
    }
    const dashboards = await client.listDashboards();
    const existingIds = new Set(dashboards.map(({ id }) => id));
    const missingIds = rawWidget.shortcut_ids.filter(
      (id) => !existingIds.has(id),
    );
    if (missingIds.length > 0) {
      throw new SprutHubError(
        "entity_not_found",
        `Shortcut target dashboard(s) not found: ${missingIds.map((id) => dashboardRef(serial, id)).join(", ")}.`,
        "home_overview",
        {
          next: { tool: "home_overview", arguments: { list: "dashboards" } },
        },
      );
    }
    payload = { items: rawWidget.shortcut_ids.map((id) => ({ id })) };
  } else {
    // weather, clock, tile
    forbidWidgetKeys(
      rawWidget,
      ["item_refs", "show_rooms", "history_group", "shortcut_ids"],
      type,
    );
    if (type === "tile") {
      warnings.push(TILE_UNRENDERED_WARNING);
    } else if (type === "weather") {
      warnings.push(WEATHER_PLACEHOLDER_WARNING);
    }
    payload = {};
  }

  return {
    widget: {
      ...(name !== undefined ? { name } : {}),
      type,
      payload,
    },
    warnings,
  };
}

function findRepeatedCharacteristicTypesAcrossDevices(resolvedItems) {
  const accessoriesByType = new Map();
  for (const { target, characteristicType } of resolvedItems) {
    if (typeof characteristicType !== "string" || characteristicType === "") {
      continue;
    }
    let aIds = accessoriesByType.get(characteristicType);
    if (!aIds) {
      aIds = new Set();
      accessoriesByType.set(characteristicType, aIds);
    }
    aIds.add(target.aId);
  }
  const repeated = [];
  for (const [characteristicType, aIds] of accessoriesByType.entries()) {
    if (aIds.size >= 2) repeated.push(characteristicType);
  }
  return repeated;
}

async function parseAndVerifyCharacteristicRefs(
  client,
  serial,
  itemRefs,
  type,
) {
  if (
    !Array.isArray(itemRefs) ||
    itemRefs.length === 0 ||
    itemRefs.length > MAX_ITEMS
  ) {
    throw new SprutHubError(
      "invalid_native_value",
      `widget.item_refs must be a non-empty array of characteristic refs (max ${MAX_ITEMS}) for ${type} widgets.`,
    );
  }
  const parsed = itemRefs.map((ref) => {
    try {
      return { ref, target: parseCharacteristicRef(ref, serial) };
    } catch (error) {
      if (
        error instanceof SprutHubError &&
        error.code === "invalid_characteristic_ref"
      ) {
        throw new SprutHubError(
          "invalid_native_value",
          `${type} widget item_refs must be characteristic refs; got ${String(ref)}.`,
        );
      }
      throw error;
    }
  });
  const catalog = await resolveHomeCatalog(client, serial);
  const resolved = [];
  for (const { ref, target } of parsed) {
    const characteristic = await verifyCharacteristicExists(
      client,
      catalog,
      target,
      ref,
    );
    resolved.push({
      target,
      characteristicType:
        characteristic.control?.type ??
        characteristic.control?.key ??
        characteristic.type,
    });
  }
  const repeatedTypes =
    (type === "characteristic" || type === "chart") && resolved.length > 1
      ? findRepeatedCharacteristicTypesAcrossDevices(resolved)
      : [];
  return {
    items: parsed.map(({ target }) => target),
    repeatedTypes,
  };
}

async function parseAndVerifyServiceRefs(client, serial, itemRefs, type) {
  if (
    !Array.isArray(itemRefs) ||
    itemRefs.length === 0 ||
    itemRefs.length > MAX_ITEMS
  ) {
    throw new SprutHubError(
      "invalid_native_value",
      `widget.item_refs must be a non-empty array of service refs (max ${MAX_ITEMS}) for ${type} widgets.`,
    );
  }
  const parsed = itemRefs.map((ref) => {
    try {
      return { ref, target: parseServiceRef(ref, serial) };
    } catch (error) {
      if (
        error instanceof SprutHubError &&
        error.code === "invalid_service_ref"
      ) {
        throw new SprutHubError(
          "invalid_native_value",
          `${type} widget item_refs must be service refs; got ${String(ref)}.`,
        );
      }
      throw error;
    }
  });
  const catalog = await resolveHomeCatalog(client, serial);
  for (const { ref, target } of parsed) {
    await verifyServiceExists(client, catalog, target, ref);
  }
  return parsed.map(({ target }) => target);
}

function notFoundError(kind) {
  return new SprutHubError(
    "entity_not_found",
    `The selected SprutHub ${kind} was not found.`,
    "home_overview",
  );
}

function attachPartialRefusalDetails(change, error, rejection) {
  const changeRef = `spruthub-change://native/${change.id}`;
  error.details = {
    ...(error.details ?? {}),
    change_ref: changeRef,
    hub_effect: "partial",
    ...(rejection ? { rejection } : {}),
    next: {
      tool: "restore_native_change",
      arguments: { change_ref: changeRef },
    },
  };
  return error;
}

// ---- Prepare ---------------------------------------------------------------

export async function prepareDashboardChange(ctx, input) {
  switch (input.operation) {
    case DASHBOARD_CREATE:
      return prepareDashboardCreate(ctx, input);
    case DASHBOARD_UPDATE:
      return prepareDashboardUpdate(ctx, input);
    case DASHBOARD_DELETE:
      return prepareDashboardDelete(ctx, input);
    case DASHBOARD_COLUMN_CREATE:
      return prepareDashboardColumnCreate(ctx, input);
    case DASHBOARD_COLUMN_UPDATE:
      return prepareDashboardColumnUpdate(ctx, input);
    case DASHBOARD_COLUMN_DELETE:
      return prepareDashboardColumnDelete(ctx, input);
    case DASHBOARD_WIDGET_CREATE:
      return prepareDashboardWidgetCreate(ctx, input);
    case DASHBOARD_WIDGET_UPDATE:
      return prepareDashboardWidgetUpdate(ctx, input);
    case DASHBOARD_WIDGET_DELETE:
      return prepareDashboardWidgetDelete(ctx, input);
    case DASHBOARD_WIDGET_MOVE:
      return prepareDashboardWidgetMove(ctx, input);
    default:
      throw new SprutHubError(
        "unsupported_native_operation",
        "This native operation is not supported.",
      );
  }
}

async function prepareDashboardCreate(ctx, input) {
  parseConfiguredHomeRef(input.target_ref, ctx.hubSerial);
  forbidUnexpectedFields(
    input,
    ["widget", "column_ref", "position"],
    DASHBOARD_CREATE,
  );
  const name = validateRequiredName(input.name, DASHBOARD_CREATE);
  const columnNames = validateColumnNames(input.column_names);
  const warnings = [];
  const dashNameWarning = nameNormalizationWarning("dashboard name", name);
  if (dashNameWarning) warnings.push(dashNameWarning);
  for (const [index, columnName] of columnNames.entries()) {
    const colWarning = nameNormalizationWarning(
      `column_names[${index}]`,
      columnName,
    );
    if (colWarning) warnings.push(colWarning);
  }
  const existing = await ctx.client.listDashboards();
  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: DASHBOARD_CREATE,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    requested_name: name,
    requested_column_names: columnNames,
    baseline_dashboard_ids: existing.map(({ id }) => id),
    ...warningRecordFields(warnings),
    created_columns: [],
    creation_owned: false,
    creation_complete: false,
    native_write_sent: false,
    native_acknowledged: false,
    last_verification: freshVerification("baseline_absent"),
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  return publicDashboardChange(change);
}

async function prepareDashboardUpdate(ctx, input) {
  const { id } = parseDashboardRef(input.target_ref, ctx.hubSerial);
  forbidUnexpectedFields(
    input,
    ["column_names", "widget", "column_ref", "position"],
    DASHBOARD_UPDATE,
  );
  const name = validateRequiredName(input.name, DASHBOARD_UPDATE);
  const warnings = [];
  const nameWarning = nameNormalizationWarning("dashboard name", name);
  if (nameWarning) warnings.push(nameWarning);
  const dashboard = await ctx.client.getDashboard(id);
  if (!dashboard) throw notFoundError("dashboard");
  if (dashboard.name === name) {
    return {
      status: "already_desired",
      operation: DASHBOARD_UPDATE,
      target_ref: input.target_ref,
      current_name: dashboard.name,
      requested_name: name,
    };
  }
  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: DASHBOARD_UPDATE,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    dashboard_id: id,
    baseline_snapshot: { id, name: dashboard.name },
    requested_name: name,
    ...warningRecordFields(warnings),
    native_write_sent: false,
    native_acknowledged: false,
    last_verification: freshVerification("baseline_observed"),
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  return publicDashboardChange(change);
}

async function prepareDashboardDelete(ctx, input) {
  const { id } = parseDashboardRef(input.target_ref, ctx.hubSerial);
  forbidUnexpectedFields(
    input,
    ["name", "column_names", "widget", "column_ref", "position"],
    DASHBOARD_DELETE,
  );
  const dashboard = await ctx.client.getDashboard(id);
  if (!dashboard) throw notFoundError("dashboard");
  const snapshot = dashboardSnapshot(dashboard);
  const columnCount = snapshot.columns.length;
  const widgetCount = snapshot.columns.reduce(
    (sum, column) => sum + column.widgets.length,
    0,
  );
  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: DASHBOARD_DELETE,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    dashboard_id: id,
    baseline_snapshot: snapshot,
    column_count: columnCount,
    widget_count: widgetCount,
    delete_confirmed: false,
    native_write_sent: false,
    native_acknowledged: false,
    last_verification: freshVerification("baseline_observed"),
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  const tellOwner =
    widgetCount > 0
      ? `Deleting dashboard «${redactSensitiveText(snapshot.name)}» cascades and removes ${columnCount} column(s) and ${widgetCount} widget(s). Confirm with the owner before calling apply_native_change.`
      : undefined;
  return {
    ...publicDashboardChange(change),
    ...(tellOwner ? { tell_owner: tellOwner } : {}),
  };
}

async function prepareDashboardColumnCreate(ctx, input) {
  const { id: dashboardId } = parseDashboardRef(
    input.target_ref,
    ctx.hubSerial,
  );
  forbidUnexpectedFields(
    input,
    ["column_names", "widget", "column_ref", "position"],
    DASHBOARD_COLUMN_CREATE,
  );
  const name = validateOptionalColumnName(input.name, { required: false });
  const warnings = [];
  if (typeof name === "string" && name.length > 0) {
    const nameWarning = nameNormalizationWarning("column name", name);
    if (nameWarning) warnings.push(nameWarning);
  }
  const dashboard = await ctx.client.getDashboard(dashboardId);
  if (!dashboard) throw notFoundError("dashboard");
  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: DASHBOARD_COLUMN_CREATE,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    dashboard_id: dashboardId,
    dashboard_name: dashboard.name,
    requested_name: name ?? "",
    has_requested_name: name !== undefined,
    baseline_column_ids: dashboard.columns.map(({ id }) => id),
    ...warningRecordFields(warnings),
    creation_owned: false,
    native_write_sent: false,
    native_acknowledged: false,
    last_verification: freshVerification("baseline_observed"),
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  return publicDashboardChange(change);
}

async function prepareDashboardColumnUpdate(ctx, input) {
  const { dashboardId, columnId } = parseDashboardColumnRef(
    input.target_ref,
    ctx.hubSerial,
  );
  forbidUnexpectedFields(
    input,
    ["column_names", "widget", "column_ref", "position"],
    DASHBOARD_COLUMN_UPDATE,
  );
  const name = validateOptionalColumnName(input.name, { required: true });
  const warnings = [];
  if (name.length > 0) {
    const nameWarning = nameNormalizationWarning("column name", name);
    if (nameWarning) warnings.push(nameWarning);
  }
  const column = await ctx.client.getDashboardColumn(dashboardId, columnId);
  if (!column) throw notFoundError("dashboard column");
  if (column.name === name) {
    return {
      status: "already_desired",
      operation: DASHBOARD_COLUMN_UPDATE,
      target_ref: input.target_ref,
      current_name: column.name,
      requested_name: name,
    };
  }
  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: DASHBOARD_COLUMN_UPDATE,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    dashboard_id: dashboardId,
    column_id: columnId,
    baseline_snapshot: {
      dashboard_id: dashboardId,
      id: columnId,
      name: column.name,
    },
    requested_name: name,
    ...warningRecordFields(warnings),
    native_write_sent: false,
    native_acknowledged: false,
    last_verification: freshVerification("baseline_observed"),
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  return publicDashboardChange(change);
}

async function prepareDashboardColumnDelete(ctx, input) {
  const { dashboardId, columnId } = parseDashboardColumnRef(
    input.target_ref,
    ctx.hubSerial,
  );
  forbidUnexpectedFields(
    input,
    ["name", "column_names", "widget", "column_ref", "position"],
    DASHBOARD_COLUMN_DELETE,
  );
  const column = await ctx.client.getDashboardColumn(dashboardId, columnId);
  if (!column) throw notFoundError("dashboard column");
  const snapshot = columnSnapshot(column);
  const widgetCount = snapshot.widgets.length;
  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: DASHBOARD_COLUMN_DELETE,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    dashboard_id: dashboardId,
    column_id: columnId,
    baseline_snapshot: snapshot,
    widget_count: widgetCount,
    delete_confirmed: false,
    native_write_sent: false,
    native_acknowledged: false,
    last_verification: freshVerification("baseline_observed"),
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  const tellOwner =
    widgetCount > 0
      ? `Deleting column «${redactSensitiveText(snapshot.name || `#${columnId}`)}» cascades and removes ${widgetCount} widget(s). Confirm with the owner before calling apply_native_change.`
      : undefined;
  return {
    ...publicDashboardChange(change),
    ...(tellOwner ? { tell_owner: tellOwner } : {}),
  };
}

async function prepareDashboardWidgetCreate(ctx, input) {
  const { dashboardId, columnId } = parseDashboardColumnRef(
    input.target_ref,
    ctx.hubSerial,
  );
  forbidUnexpectedFields(
    input,
    ["name", "column_names", "column_ref", "position"],
    DASHBOARD_WIDGET_CREATE,
    WIDGET_NAME_HINT,
  );
  const { widget: requestedWidget, warnings } = await validateAndBuildWidget(
    ctx.client,
    ctx.hubSerial,
    input.widget,
    undefined,
  );
  const column = await ctx.client.getDashboardColumn(dashboardId, columnId);
  if (!column) throw notFoundError("dashboard column");
  const historyCheck =
    requestedWidget.type === "chart"
      ? await checkHistoryApp(ctx.client, ctx.hubSerial)
      : { history_app_missing: false };
  if (historyCheck.history_app_missing) {
    warnings.push(historyCheck.warning);
  }
  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: DASHBOARD_WIDGET_CREATE,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    dashboard_id: dashboardId,
    column_id: columnId,
    requested_widget: requestedWidget,
    baseline_widget_ids: column.widgets.map(({ id }) => id),
    ...warningRecordFields(warnings, historyCheck.history_app_missing),
    creation_owned: false,
    native_write_sent: false,
    native_acknowledged: false,
    last_verification: freshVerification("baseline_observed"),
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  return publicDashboardChange(change);
}

async function prepareDashboardWidgetUpdate(ctx, input) {
  const { dashboardId, widgetId } = parseDashboardWidgetRef(
    input.target_ref,
    ctx.hubSerial,
  );
  forbidUnexpectedFields(
    input,
    ["name", "column_names", "column_ref", "position"],
    DASHBOARD_WIDGET_UPDATE,
    WIDGET_NAME_HINT,
  );
  const existing = await ctx.client.getDashboardWidget(dashboardId, widgetId);
  if (!existing) throw notFoundError("dashboard widget");
  if (!existing.type || !WIDGET_TYPE_SET.has(existing.type)) {
    throw new SprutHubError(
      "unsupported_widget_type",
      "This widget uses a native SprutHub widget type not supported in this slice.",
    );
  }
  const baseline = widgetSnapshot(existing);
  const { widget: requestedWidget, warnings } = await validateAndBuildWidget(
    ctx.client,
    ctx.hubSerial,
    input.widget,
    baseline.name,
  );
  const historyCheck =
    requestedWidget.type === "chart"
      ? await checkHistoryApp(ctx.client, ctx.hubSerial)
      : { history_app_missing: false };
  if (historyCheck.history_app_missing) {
    warnings.push(historyCheck.warning);
  }
  const warningFields = warningRecordFields(
    warnings,
    historyCheck.history_app_missing,
  );
  if (sameWidgetContent(baseline, requestedWidget)) {
    return {
      status: "already_desired",
      operation: DASHBOARD_WIDGET_UPDATE,
      target_ref: input.target_ref,
      ...warningFields,
    };
  }
  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: DASHBOARD_WIDGET_UPDATE,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    dashboard_id: dashboardId,
    column_id: baseline.column_id,
    widget_id: widgetId,
    baseline_snapshot: baseline,
    requested_widget: requestedWidget,
    ...warningFields,
    native_write_sent: false,
    native_acknowledged: false,
    last_verification: freshVerification("baseline_observed"),
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  return publicDashboardChange(change);
}

async function prepareDashboardWidgetDelete(ctx, input) {
  const { dashboardId, widgetId } = parseDashboardWidgetRef(
    input.target_ref,
    ctx.hubSerial,
  );
  forbidUnexpectedFields(
    input,
    ["name", "column_names", "widget", "column_ref", "position"],
    DASHBOARD_WIDGET_DELETE,
  );
  const existing = await ctx.client.getDashboardWidget(dashboardId, widgetId);
  if (!existing) throw notFoundError("dashboard widget");
  if (!existing.type || !WIDGET_TYPE_SET.has(existing.type)) {
    throw new SprutHubError(
      "unsupported_widget_type",
      "This widget uses a native SprutHub widget type not supported in this slice.",
    );
  }
  const baseline = widgetSnapshot(existing);
  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: DASHBOARD_WIDGET_DELETE,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    dashboard_id: dashboardId,
    column_id: baseline.column_id,
    widget_id: widgetId,
    baseline_snapshot: baseline,
    delete_confirmed: false,
    native_write_sent: false,
    native_acknowledged: false,
    last_verification: freshVerification("baseline_observed"),
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  return publicDashboardChange(change);
}

async function prepareDashboardWidgetMove(ctx, input) {
  const { dashboardId, widgetId } = parseDashboardWidgetRef(
    input.target_ref,
    ctx.hubSerial,
  );
  forbidUnexpectedFields(
    input,
    ["name", "column_names", "widget"],
    DASHBOARD_WIDGET_MOVE,
  );
  let targetColumnId;
  if (input.column_ref !== undefined) {
    const parsedCol = parseDashboardColumnRef(input.column_ref, ctx.hubSerial);
    if (parsedCol.dashboardId !== dashboardId) {
      throw new SprutHubError(
        "invalid_native_value",
        "dashboard_widget_move cannot move a widget to a column on a different dashboard.",
        "prepare_native_change",
      );
    }
    targetColumnId = parsedCol.columnId;
  }
  if (
    input.position !== undefined &&
    (!Number.isSafeInteger(input.position) || input.position < 0)
  ) {
    throw new SprutHubError(
      "invalid_native_value",
      "position must be a non-negative integer (0-based index).",
      "prepare_native_change",
    );
  }
  const dashboard = await ctx.client.getDashboard(dashboardId);
  if (!dashboard) throw notFoundError("dashboard widget");
  let sourceCol = null;
  let widget = null;
  for (const column of dashboard.columns) {
    const found = column.widgets.find(({ id }) => id === widgetId);
    if (found) {
      sourceCol = column;
      widget = found;
      break;
    }
  }
  if (!sourceCol || !widget) throw notFoundError("dashboard widget");
  const destColId = targetColumnId ?? sourceCol.id;
  const destCol = dashboard.columns.find(({ id }) => id === destColId);
  if (!destCol) throw notFoundError("dashboard column");

  const sameColumn = sourceCol.id === destCol.id;
  if (sameColumn && input.position === undefined) {
    throw new SprutHubError(
      "invalid_native_change",
      "position is required when moving a widget within the same column (or pass a different column_ref).",
      "prepare_native_change",
    );
  }

  const sourceSorted = sortColumnWidgets(sourceCol.widgets);
  const currentPosition = sourceSorted.findIndex(({ id }) => id === widgetId);
  const destSorted = sameColumn
    ? sourceSorted
    : sortColumnWidgets(destCol.widgets);
  const destWithoutSelf = destSorted.filter(({ id }) => id !== widgetId);
  const maxPosition = destWithoutSelf.length;
  const targetPosition =
    input.position !== undefined ? input.position : maxPosition;
  if (targetPosition < 0 || targetPosition > maxPosition) {
    throw new SprutHubError(
      "invalid_native_value",
      `position must be between 0 and ${maxPosition} for the destination column.`,
      "prepare_native_change",
    );
  }

  const nextDestIds = destWithoutSelf.map(({ id }) => id);
  nextDestIds.splice(targetPosition, 0, widgetId);

  const baselineColumns = sameColumn
    ? [{ column_id: sourceCol.id, widgets: columnLayoutEntries(sourceCol) }]
    : [
        { column_id: sourceCol.id, widgets: columnLayoutEntries(sourceCol) },
        { column_id: destCol.id, widgets: columnLayoutEntries(destCol) },
      ];
  const targetColumns = sameColumn
    ? [
        {
          column_id: sourceCol.id,
          widgets: nextDestIds.map((id, order) => ({ id, order })),
        },
      ]
    : [
        {
          column_id: sourceCol.id,
          widgets: sourceSorted
            .filter(({ id }) => id !== widgetId)
            .map(({ id }, order) => ({ id, order })),
        },
        {
          column_id: destCol.id,
          widgets: nextDestIds.map((id, order) => ({ id, order })),
        },
      ];
  const targetOrders = targetColumns.flatMap(({ column_id, widgets }) =>
    widgets.map(({ id, order }) => ({
      dashboardId,
      columnId: column_id,
      id,
      order,
    })),
  );

  const sourceColumnRef = dashboardColumnRef(
    ctx.hubSerial,
    dashboardId,
    sourceCol.id,
  );
  const destColumnRef = dashboardColumnRef(
    ctx.hubSerial,
    dashboardId,
    destCol.id,
  );

  if (
    sameColumn &&
    currentPosition === targetPosition &&
    sameColumnsLayout(dashboard, targetColumns)
  ) {
    return {
      status: "already_desired",
      operation: DASHBOARD_WIDGET_MOVE,
      target_ref: input.target_ref,
      column_ref: destColumnRef,
      position: targetPosition,
    };
  }

  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: DASHBOARD_WIDGET_MOVE,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    dashboard_id: dashboardId,
    widget_id: widgetId,
    widget_name: widget.name ?? "",
    widget_type: widget.type ?? undefined,
    source_column_id: sourceCol.id,
    source_column_ref: sourceColumnRef,
    source_column_name: sourceCol.name ?? "",
    source_position: currentPosition,
    column_id: destCol.id,
    column_ref: destColumnRef,
    dest_column_name: destCol.name ?? "",
    target_position: targetPosition,
    baseline_columns: baselineColumns,
    target_columns: targetColumns,
    target_orders: targetOrders,
    native_write_sent: false,
    native_acknowledged: false,
    last_verification: freshVerification("baseline_observed"),
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  return publicDashboardChange(change);
}

// ---- Apply -----------------------------------------------------------------

export async function applyDashboardChange(ctx, change) {
  if (change.status === "restored") return ctx.publicStored(change);
  const unfinished = await followStored(ctx, change);
  if (unfinished) return lookWhileUndoing(ctx, change, unfinished);
  switch (change.kind) {
    case DASHBOARD_CREATE:
      return applyDashboardCreate(ctx, change);
    case DASHBOARD_UPDATE:
      return applyDashboardUpdate(ctx, change);
    case DASHBOARD_DELETE:
      return applyDashboardDelete(ctx, change);
    case DASHBOARD_COLUMN_CREATE:
      return applyDashboardColumnCreate(ctx, change);
    case DASHBOARD_COLUMN_UPDATE:
      return applyDashboardColumnUpdate(ctx, change);
    case DASHBOARD_COLUMN_DELETE:
      return applyDashboardColumnDelete(ctx, change);
    case DASHBOARD_WIDGET_CREATE:
      return applyDashboardWidgetCreate(ctx, change);
    case DASHBOARD_WIDGET_UPDATE:
      return applyDashboardWidgetUpdate(ctx, change);
    case DASHBOARD_WIDGET_DELETE:
      return applyDashboardWidgetDelete(ctx, change);
    case DASHBOARD_WIDGET_MOVE:
      return applyDashboardWidgetMove(ctx, change);
    default:
      throw new SprutHubError(
        "unsupported_native_operation",
        "This native operation is not supported.",
      );
  }
}

function recordUnknownDashboardCreate(ctx, change, before, name) {
  return recordUnknownCreate(ctx, change, {
    list: () => ctx.client.listDashboards(),
    before,
    isAlike: (dashboard) => matchesDashboardName(name, dashboard.name ?? ""),
    candidateOf: (dashboard) => ({
      id: dashboard.id,
      ref: dashboardRef(ctx.hubSerial, dashboard.id),
      name: dashboard.name ?? "",
    }),
    field: "candidate_dashboards",
    reason: "dashboard_creation_outcome_unknown",
    results: {
      observed: "unowned_matching_dashboard_observed",
      missing: "matching_dashboard_missing",
    },
  });
}

// A dashboard is filled part by part: the requested columns of a creation, the
// columns and widgets an undo of a deletion puts back. What a stop in the
// middle is called in each.
const REQUESTED_COLUMNS = {
  incomplete: { creation_complete: false },
  refusedReason: "partial_column_creation_refused",
  refusedResult: "partial_dashboard_created",
  unknownReason: "dashboard_column_creation_outcome_unknown",
  partialResult: "partial_dashboard_observed",
};
const RECREATED_PARTS = {
  incomplete: { recreation_complete: false },
  refusedReason: "partial_recreation_refused",
  refusedResult: "partial_recreation_refused",
  unknownReason: "recreation_step_outcome_unknown",
  partialResult: "partial_recreation_observed",
};
const PART_TWICE = "recreated_part_twice";

async function observedDashboard(ctx, dashboardId) {
  const live = await ctx.client.getDashboard(dashboardId);
  return live && dashboardSnapshot(live);
}

// Creates one part and records it; answers only when stopped.
async function sendPart(ctx, change, step, part) {
  step.status = "sent";
  await ctx.store.save(change);
  let created;
  try {
    created = await part.send();
  } catch (error) {
    const refused = !isUncertainWriteError(error);
    if (refused) step.status = "refused";
    const observed = await part.observe().catch(() => null);
    const partial = {
      ...part.incomplete,
      ...(observed ? { observed_snapshot: observed } : {}),
    };
    if (refused) {
      const rejection = writeRejection(error);
      await ctx.finishNative(change, "conflict", undefined, {
        ...partial,
        ...(rejection && change.write_intent
          ? { write_intent: { ...change.write_intent, rejection } }
          : {}),
        conflict_reason: part.refusedReason,
        last_verification: freshVerification(part.refusedResult),
      });
      throw attachPartialRefusalDetails(change, error, rejection);
    }
    return ctx.finishNative(change, "uncertain", undefined, {
      ...partial,
      conflict_reason: part.unknownReason,
      last_verification: observed
        ? freshVerification(part.partialResult)
        : failedVerification(error),
    });
  }
  keepPart(step, part, created);
  await ctx.store.save(change);
  return undefined;
}

function keepPart(step, part, created) {
  step.status = "created";
  step.created_id = created.id;
  part.record(created);
}

// Whether a part whose create lost its answer can be told from what is new
// beside the others: one alike is that part; nothing new, and it is sent again,
// as the last read of the dashboard shows whether both requests arrived.
// Anything else is for the owner to tell apart.
function settleLostPart(step, part, added) {
  if (added.length === 0) {
    sendPartAgain(step);
    return true;
  }
  if (added.length > 1 || !part.isAlike(added[0])) return false;
  keepPart(step, part, added[0]);
  return true;
}

function sendPartAgain(step) {
  step.status = "pending";
  step.resent = true;
}

// The filling goes on from where it stopped: refused parts are tried again.
function resumeFilling(change, steps, direction) {
  forgetCandidates(change);
  for (const step of steps) {
    if (step.status === "refused") step.status = "pending";
  }
  change.status = direction === "apply" ? "applying" : "restoring";
  change.conflict_reason = undefined;
  change.write_intent = {
    ...change.write_intent,
    direction,
    phase: "sending",
    at: new Date().toISOString(),
    rejection: undefined,
  };
}

function byOrder(left, right) {
  return (left.order ?? 0) - (right.order ?? 0) || left.id - right.id;
}

// The columns beside the confirmed ones of a dashboard this change created,
// or null once its name or a confirmed column is no longer as it left them.
function columnsBesideCreated(change, live) {
  const confirmed = change.created_columns ?? [];
  const isConfirmed = ({ id }) => confirmed.some((column) => column.id === id);
  const columns = live.columns.toSorted(byOrder);
  const kept = columns.filter(isConfirmed);
  const storedName = change.applied_snapshot?.name;
  const sameName =
    storedName === undefined
      ? matchesDashboardName(
          change.applied_dashboard_name ?? change.requested_name,
          live.name,
        )
      : live.name === storedName;
  return sameName &&
    confirmed.every(
      ({ id, name }, index) =>
        kept[index]?.id === id && matchesDashboardName(name, kept[index].name),
    )
    ? columns.filter((column) => !isConfirmed(column))
    : null;
}

function requestedColumn(ctx, change, step) {
  const dashboardId = change.created_dashboard_id;
  return {
    ...REQUESTED_COLUMNS,
    observe: () => observedDashboard(ctx, dashboardId),
    send: () =>
      ctx.client.createDashboardColumn({ dashboardId, name: step.name }),
    isAlike: ({ name }) => matchesDashboardName(step.name, name),
    record: ({ id, name }) => {
      step.acknowledged = true;
      change.created_columns.push({
        ref: dashboardColumnRef(ctx.hubSerial, dashboardId, id),
        id,
        name,
        ...(name !== step.name
          ? { hub_normalized_name: { requested: step.name, stored: name } }
          : {}),
      });
    },
  };
}

async function applyDashboardCreate(ctx, change) {
  if (change.created_dashboard_id !== undefined) {
    return change.creation_complete === false && !isPendingRestoreIntent(change)
      ? continueDashboardCreate(ctx, change)
      : getDashboardCreate(ctx, change);
  }
  const settled = await settleSentApply(change, () =>
    getDashboardCreate(ctx, change),
  );
  if (settled) return settled;
  change.baseline_dashboard_ids = (await ctx.client.listDashboards()).map(
    ({ id }) => id,
  );
  return writeChange(ctx, change, "apply", {
    send: () => ctx.client.createDashboard({ name: change.requested_name }),
    settle: (lostReply, created) =>
      lostReply !== null
        ? recordUnknownDashboardCreate(
            ctx,
            change,
            change.baseline_dashboard_ids,
            change.requested_name,
          )
        : createRequestedColumns(ctx, change, created),
  });
}

async function createRequestedColumns(ctx, change, created) {
  change.created_dashboard_id = created.id;
  change.created_dashboard_ref = dashboardRef(ctx.hubSerial, created.id);
  change.applied_dashboard_name = created.name;
  if (created.name !== change.requested_name) {
    change.hub_normalized_name = {
      requested: change.requested_name,
      stored: created.name,
    };
  }
  change.creation_owned = true;
  change.creation_complete = false;
  change.created_columns = [];
  change.column_steps = change.requested_column_names.map((name) => ({
    name,
    status: "pending",
    sent: false,
    acknowledged: false,
  }));
  await ctx.store.save(change);
  return createPendingColumns(ctx, change);
}

async function continueDashboardCreate(ctx, change) {
  const live = await ctx.client.getDashboard(change.created_dashboard_id);
  if (live === null) return finishCreatedDashboard(ctx, change, live);
  const added = columnsBesideCreated(change, live);
  const lost = change.column_steps.find(({ status }) => status === "sent");
  const own =
    added !== null &&
    (lost
      ? settleLostPart(lost, requestedColumn(ctx, change, lost), added)
      : added.length === 0);
  if (!own) return finishChangedDashboard(ctx, change, live);
  resumeFilling(change, change.column_steps, "apply");
  return createPendingColumns(ctx, change);
}

async function createPendingColumns(ctx, change) {
  for (const step of change.column_steps) {
    if (step.status !== "pending") continue;
    step.sent = true;
    const stopped = await sendPart(
      ctx,
      change,
      step,
      requestedColumn(ctx, change, step),
    );
    if (stopped) return stopped;
  }
  return finishCreatedDashboard(
    ctx,
    change,
    await ctx.client.getDashboard(change.created_dashboard_id),
  );
}

function finishCreatedDashboard(ctx, change, live) {
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      creation_complete: false,
      conflict_reason: "created_dashboard_missing",
      last_verification: freshVerification("created_dashboard_missing"),
    });
  }
  if (columnsBesideCreated(change, live)?.length !== 0) {
    return finishChangedDashboard(ctx, change, live);
  }
  return ctx.finishNative(change, "applied", undefined, {
    creation_complete: true,
    applied_snapshot: dashboardSnapshot(live),
    last_verification: freshVerification("created_dashboard_observed"),
  });
}

function finishChangedDashboard(ctx, change, live) {
  return ctx.finishNative(change, "conflict", undefined, {
    observed_snapshot: dashboardSnapshot(live),
    conflict_reason: "dashboard_changed_since",
    last_verification: freshVerification("dashboard_changed_since"),
  });
}

async function applyDashboardUpdate(ctx, change) {
  const settled = await settleSentApply(change, () =>
    getDashboardUpdate(ctx, change),
  );
  if (settled) return settled;
  const live = await ctx.client.getDashboard(change.dashboard_id);
  if (!live) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  if (live.name !== change.baseline_snapshot.name) {
    return ctx.finishNative(change, "conflict", undefined, {
      observed_name: live.name,
      conflict_reason: "dashboard_changed_since",
      last_verification: freshVerification("dashboard_changed_since"),
    });
  }
  return writeChange(ctx, change, "apply", {
    send: () =>
      ctx.client.updateDashboard(change.dashboard_id, {
        name: change.requested_name,
      }),
    settle: (lostReply) =>
      reconcileDashboardUpdate(ctx, change, "apply", lostReply !== null),
  });
}

async function applyDashboardDelete(ctx, change) {
  const settled = await settleSentApply(change, () =>
    getDashboardDelete(ctx, change),
  );
  if (settled) return settled;
  const live = await ctx.client.getDashboard(change.dashboard_id);
  if (!live) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  const snapshot = dashboardSnapshot(live);
  if (!sameDashboardStructure(snapshot, change.baseline_snapshot)) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_changed_since",
      last_verification: freshVerification("dashboard_changed_since"),
    });
  }
  // What undo puts back: the places as they are right before the delete.
  change.baseline_snapshot = snapshot;
  change.removed_shortcuts = await shortcutsTo(ctx, change.dashboard_id);
  return writeChange(ctx, change, "apply", {
    send: () => ctx.client.deleteDashboard(change.dashboard_id),
    settle: (lostReply) =>
      reconcileDashboardDeleteApply(ctx, change, lostReply !== null),
  });
}

// The shortcuts of the other dashboards that lead to this one: the hub takes it
// out of them when it is deleted and leaves the rest of the list.
async function shortcutsTo(ctx, dashboardId) {
  const dashboards = await ctx.client.getDashboards();
  return dashboards
    .filter(({ id }) => id !== dashboardId)
    .flatMap((dashboard) =>
      widgetsOf(dashboardSnapshot(dashboard))
        .filter(
          (widget) =>
            widget.type === "shortcut" &&
            shortcutIds(widget).includes(dashboardId),
        )
        .map((widget) => ({ ...widget, dashboard_name: dashboard.name })),
    );
}

const shortcutIds = ({ payload }) => (payload?.items ?? []).map(({ id }) => id);

const withShortcutIds = (widget, ids) => ({
  ...widget,
  payload: { ...widget.payload, items: ids.map((id) => ({ id })) },
});

function columnCandidate(ctx, dashboardId, { id, name }) {
  return {
    id,
    ref: dashboardColumnRef(ctx.hubSerial, dashboardId, id),
    name: name ?? "",
  };
}

function widgetCandidate(ctx, dashboardId, { id, name, type }) {
  return {
    id,
    ref: dashboardWidgetRef(ctx.hubSerial, dashboardId, id),
    name: name ?? "",
    type,
  };
}

function widgetsOf(dashboard) {
  return (dashboard?.columns ?? []).flatMap(({ widgets }) => widgets);
}

function recordUnknownColumnCreate(ctx, change, before, name) {
  return recordUnknownCreate(ctx, change, {
    list: async () =>
      (await ctx.client.getDashboard(change.dashboard_id))?.columns ?? [],
    before,
    isAlike: (column) => matchesDashboardName(name ?? "", column.name ?? ""),
    candidateOf: (column) => columnCandidate(ctx, change.dashboard_id, column),
    field: "candidate_columns",
    reason: "column_creation_outcome_unknown",
    results: {
      observed: "unowned_matching_column_observed",
      missing: "matching_column_missing",
    },
  });
}

async function applyDashboardColumnCreate(ctx, change) {
  if (change.created_column_id !== undefined) {
    return getDashboardColumnCreate(ctx, change);
  }
  const settled = await settleSentApply(change, () =>
    getDashboardColumnCreate(ctx, change),
  );
  if (settled) return settled;
  const dashboard = await ctx.client.getDashboard(change.dashboard_id);
  if (!dashboard) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  change.baseline_column_ids = dashboard.columns.map(({ id }) => id);
  return writeChange(ctx, change, "apply", {
    send: () =>
      ctx.client.createDashboardColumn({
        dashboardId: change.dashboard_id,
        ...(change.has_requested_name ? { name: change.requested_name } : {}),
      }),
    settle: (lostReply, created) =>
      lostReply !== null
        ? recordUnknownColumnCreate(
            ctx,
            change,
            change.baseline_column_ids,
            change.requested_name,
          )
        : finishColumnCreate(ctx, change, created),
  });
}

async function finishColumnCreate(ctx, change, created) {
  change.created_column_id = created.id;
  change.created_column_ref = dashboardColumnRef(
    ctx.hubSerial,
    change.dashboard_id,
    created.id,
  );
  if (change.has_requested_name && created.name !== change.requested_name) {
    change.hub_normalized_name = {
      requested: change.requested_name,
      stored: created.name,
    };
  }
  change.creation_owned = true;
  change.applied_snapshot = columnSnapshot(created);
  await ctx.store.save(change);
  return getDashboardColumnCreate(ctx, change);
}

async function applyDashboardColumnUpdate(ctx, change) {
  const settled = await settleSentApply(change, () =>
    getDashboardColumnUpdate(ctx, change),
  );
  if (settled) return settled;
  const live = await ctx.client.getDashboardColumn(
    change.dashboard_id,
    change.column_id,
  );
  if (!live) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "column_missing",
      last_verification: freshVerification("column_missing"),
    });
  }
  if (live.name !== change.baseline_snapshot.name) {
    return ctx.finishNative(change, "conflict", undefined, {
      observed_name: live.name,
      conflict_reason: "column_changed_since",
      last_verification: freshVerification("column_changed_since"),
    });
  }
  return writeChange(ctx, change, "apply", {
    send: () =>
      ctx.client.updateDashboardColumn(change.dashboard_id, change.column_id, {
        name: change.requested_name,
      }),
    settle: (lostReply) =>
      reconcileDashboardColumnUpdate(ctx, change, "apply", lostReply !== null),
  });
}

async function applyDashboardColumnDelete(ctx, change) {
  const settled = await settleSentApply(change, () =>
    getDashboardColumnDelete(ctx, change),
  );
  if (settled) return settled;
  const live = await ctx.client.getDashboardColumn(
    change.dashboard_id,
    change.column_id,
  );
  if (!live) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "column_missing",
      last_verification: freshVerification("column_missing"),
    });
  }
  const snapshot = columnSnapshot(live);
  if (!sameColumnStructure(snapshot, change.baseline_snapshot)) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "column_changed_since",
      last_verification: freshVerification("column_changed_since"),
    });
  }
  change.baseline_snapshot = snapshot;
  return writeChange(ctx, change, "apply", {
    send: () =>
      ctx.client.deleteDashboardColumn(change.dashboard_id, change.column_id),
    settle: (lostReply) =>
      reconcileDashboardColumnDeleteApply(ctx, change, lostReply !== null),
  });
}

function recordUnknownWidgetCreate(ctx, change, before, requested) {
  return recordUnknownCreate(ctx, change, {
    // Of the whole dashboard: the owner may have moved it to another column.
    list: async () =>
      widgetsOf(await ctx.client.getDashboard(change.dashboard_id)),
    before,
    isAlike: (widget) =>
      sameWidgetContent(widgetSnapshot(widget), requested, {
        allowNormalizedName: true,
      }),
    candidateOf: (widget) => widgetCandidate(ctx, change.dashboard_id, widget),
    field: "candidate_widgets",
    reason: "widget_creation_outcome_unknown",
    results: {
      observed: "unowned_matching_widget_observed",
      missing: "matching_widget_missing",
    },
  });
}

async function applyDashboardWidgetCreate(ctx, change) {
  if (change.created_widget_id !== undefined) {
    return getDashboardWidgetCreate(ctx, change);
  }
  const settled = await settleSentApply(change, () =>
    getDashboardWidgetCreate(ctx, change),
  );
  if (settled) return settled;
  const dashboard = await ctx.client.getDashboard(change.dashboard_id);
  if (!dashboard?.columns.some(({ id }) => id === change.column_id)) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "column_missing",
      last_verification: freshVerification("column_missing"),
    });
  }
  const missingRefs = await findMissingLiveWidgetRefs(
    ctx,
    change.home_ref,
    change.requested_widget,
  );
  if (missingRefs.length > 0) {
    return ctx.finishNative(change, "conflict", undefined, {
      missing_refs: missingRefs,
      conflict_reason: "referenced_entity_missing",
      last_verification: freshVerification("referenced_entity_missing"),
    });
  }
  change.baseline_widget_ids = widgetsOf(dashboard).map(({ id }) => id);
  return writeChange(ctx, change, "apply", {
    send: () =>
      ctx.client.createDashboardWidget({
        dashboardId: change.dashboard_id,
        columnId: change.column_id,
        ...(change.requested_widget.name !== undefined
          ? { name: change.requested_widget.name }
          : {}),
        kindKey: change.requested_widget.type,
        payload: change.requested_widget.payload,
      }),
    settle: (lostReply, created) =>
      lostReply !== null
        ? recordUnknownWidgetCreate(
            ctx,
            change,
            change.baseline_widget_ids,
            change.requested_widget,
          )
        : finishWidgetCreate(ctx, change, created),
  });
}

async function finishWidgetCreate(ctx, change, created) {
  change.created_widget_id = created.id;
  change.created_widget_ref = dashboardWidgetRef(
    ctx.hubSerial,
    change.dashboard_id,
    created.id,
  );
  const requestedWidgetName = change.requested_widget.name ?? "";
  if (
    change.requested_widget.name !== undefined &&
    created.name !== requestedWidgetName
  ) {
    change.hub_normalized_name = {
      requested: requestedWidgetName,
      stored: created.name,
    };
  }
  change.creation_owned = true;
  change.applied_snapshot = widgetSnapshot(created);
  await ctx.store.save(change);
  return getDashboardWidgetCreate(ctx, change);
}

async function applyDashboardWidgetUpdate(ctx, change) {
  const settled = await settleSentApply(change, () =>
    getDashboardWidgetUpdate(ctx, change),
  );
  if (settled) return settled;
  const live = await ctx.client.getDashboardWidget(
    change.dashboard_id,
    change.widget_id,
  );
  if (!live) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_missing",
      last_verification: freshVerification("widget_missing"),
    });
  }
  if (!sameWidgetContent(widgetSnapshot(live), change.baseline_snapshot)) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_changed_since",
      last_verification: freshVerification("widget_changed_since"),
    });
  }
  const missingRefs = await findMissingLiveWidgetRefs(
    ctx,
    change.home_ref,
    change.requested_widget,
  );
  if (missingRefs.length > 0) {
    return ctx.finishNative(change, "conflict", undefined, {
      missing_refs: missingRefs,
      conflict_reason: "referenced_entity_missing",
      last_verification: freshVerification("referenced_entity_missing"),
    });
  }
  return writeChange(ctx, change, "apply", {
    send: () =>
      ctx.client.updateDashboardWidget(change.dashboard_id, change.widget_id, {
        name: change.requested_widget.name,
        kindKey: change.requested_widget.type,
        payload: change.requested_widget.payload,
      }),
    settle: (lostReply) =>
      reconcileDashboardWidgetUpdate(ctx, change, "apply", lostReply !== null),
  });
}

function isWidgetToDelete(widget, { baseline_snapshot: before }) {
  return (
    widget.column_id === before.column_id && sameWidgetContent(widget, before)
  );
}

async function applyDashboardWidgetDelete(ctx, change) {
  const settled = await settleSentApply(change, () =>
    getDashboardWidgetDelete(ctx, change),
  );
  if (settled) return settled;
  const live = await ctx.client.getDashboardWidget(
    change.dashboard_id,
    change.widget_id,
  );
  if (!live) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_missing",
      last_verification: freshVerification("widget_missing"),
    });
  }
  const snapshot = widgetSnapshot(live);
  if (!isWidgetToDelete(snapshot, change)) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_changed_since",
      last_verification: freshVerification("widget_changed_since"),
    });
  }
  change.baseline_snapshot = snapshot;
  return writeChange(ctx, change, "apply", {
    send: () =>
      ctx.client.deleteDashboardWidget(change.dashboard_id, change.widget_id),
    settle: (lostReply) =>
      reconcileDashboardWidgetDeleteApply(ctx, change, lostReply !== null),
  });
}

async function applyDashboardWidgetMove(ctx, change) {
  const settled = await settleSentApply(change, () =>
    getDashboardWidgetMove(ctx, change),
  );
  if (settled) return settled;
  const live = await ctx.client.getDashboard(change.dashboard_id);
  if (!live) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  for (const { column_id: columnId } of change.baseline_columns) {
    if (!live.columns.some(({ id }) => id === columnId)) {
      return ctx.finishNative(change, "conflict", undefined, {
        conflict_reason: "column_missing",
        last_verification: freshVerification("column_missing"),
      });
    }
  }
  const hasWidget = live.columns.some((column) =>
    column.widgets.some(({ id }) => id === change.widget_id),
  );
  if (!hasWidget) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_missing",
      last_verification: freshVerification("widget_missing"),
    });
  }
  if (!sameColumnsLayout(live, change.baseline_columns)) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_layout_changed_since",
      last_verification: freshVerification("dashboard_layout_changed_since"),
    });
  }
  return writeChange(ctx, change, "apply", {
    send: () => ctx.client.reorderDashboardWidgets(change.target_orders),
    settle: (lostReply) =>
      reconcileDashboardWidgetMove(ctx, change, "apply", lostReply !== null),
  });
}

// ---- Get & Reconcile -------------------------------------------------------
// Read-only get_native_change MUST NOT call finishNative on already-settled
// (applied / restored / conflict) records so updated_at and history ordering
// remain stable, and MUST NEVER flip in-flight restore/uncertain/conflict
// records back to applied.

export async function getDashboardChange(ctx, change) {
  const unfinished = await followStored(ctx, change);
  if (unfinished) return lookWhileUndoing(ctx, change, unfinished);
  switch (change.kind) {
    case DASHBOARD_CREATE:
      return getDashboardCreate(ctx, change);
    case DASHBOARD_UPDATE:
      return getDashboardUpdate(ctx, change);
    case DASHBOARD_DELETE:
      return getDashboardDelete(ctx, change);
    case DASHBOARD_COLUMN_CREATE:
      return getDashboardColumnCreate(ctx, change);
    case DASHBOARD_COLUMN_UPDATE:
      return getDashboardColumnUpdate(ctx, change);
    case DASHBOARD_COLUMN_DELETE:
      return getDashboardColumnDelete(ctx, change);
    case DASHBOARD_WIDGET_CREATE:
      return getDashboardWidgetCreate(ctx, change);
    case DASHBOARD_WIDGET_UPDATE:
      return getDashboardWidgetUpdate(ctx, change);
    case DASHBOARD_WIDGET_DELETE:
      return getDashboardWidgetDelete(ctx, change);
    case DASHBOARD_WIDGET_MOVE:
      return getDashboardWidgetMove(ctx, change);
    default:
      throw new SprutHubError(
        "unsupported_native_operation",
        "This native operation is not supported.",
      );
  }
}

async function getDashboardCreate(ctx, change) {
  if (
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned" ||
    change.status === "restored"
  ) {
    return ctx.publicStored(change);
  }
  if (change.created_dashboard_id === undefined) {
    if (change.native_write_sent === true) {
      return recordUnknownDashboardCreate(
        ctx,
        change,
        change.baseline_dashboard_ids,
        change.requested_name,
      );
    }
    return ctx.publicStored(change);
  }
  let live;
  try {
    live = await ctx.client.getDashboard(change.created_dashboard_id);
  } catch (error) {
    return finishUnread(ctx, change, error, publicDashboardChange);
  }
  if (live === null) {
    if (isPendingRestoreIntent(change)) {
      return ctx.finishNative(change, "restored", undefined, {
        ...(change.write_intent?.acknowledged === false
          ? { recovered_after_uncertain_write: true }
          : {}),
        last_verification: freshVerification("created_dashboard_absent"),
      });
    }
    if (change.status === "conflict") {
      return publicDashboardChange(change, {
        verification: freshVerification("created_dashboard_missing"),
      });
    }
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "created_dashboard_missing",
      last_verification: freshVerification("created_dashboard_missing"),
    });
  }
  if (isPendingRestoreIntent(change)) {
    return finishWithoutEffect(ctx, change, "created_dashboard_still_present", {
      observed_snapshot: dashboardSnapshot(live),
    });
  }
  if (change.status === "conflict") {
    return publicDashboardChange(change, {
      verification: freshVerification(change.conflict_reason ?? "conflict"),
    });
  }
  if (["applying", "uncertain"].includes(change.status)) {
    return (change.column_steps ?? []).some(
      ({ status }) => status !== "created",
    )
      ? ctx.finishNative(change, "uncertain", undefined, {
          observed_snapshot: dashboardSnapshot(live),
          conflict_reason: REQUESTED_COLUMNS.unknownReason,
          last_verification: freshVerification(REQUESTED_COLUMNS.partialResult),
        })
      : finishCreatedDashboard(ctx, change, live);
  }
  return publicDashboardChange(change, {
    verification: freshVerification("created_dashboard_observed"),
  });
}

async function reconcileDashboardUpdate(
  ctx,
  change,
  direction,
  uncertainWrite,
) {
  let live;
  try {
    live = await ctx.client.getDashboard(change.dashboard_id);
  } catch (error) {
    return ctx.finishNative(change, "uncertain", undefined, {
      last_verification: failedVerification(error),
    });
  }
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  const targetName =
    direction === "apply"
      ? change.requested_name
      : change.baseline_snapshot.name;
  const previousName =
    direction === "apply"
      ? change.baseline_snapshot.name
      : change.applied_snapshot?.name;
  const exactMatch = live.name === targetName;
  const normalizedMatch =
    isHubNormalizedDashboardName(targetName, live.name) &&
    (!uncertainWrite || live.name !== previousName);
  if (exactMatch || normalizedMatch) {
    return ctx.finishNative(
      change,
      direction === "apply" ? "applied" : "restored",
      undefined,
      {
        ...(direction === "apply"
          ? { applied_snapshot: { id: live.id, name: live.name } }
          : {}),
        ...(direction === "apply" && normalizedMatch
          ? {
              hub_normalized_name: {
                requested: targetName,
                stored: live.name,
              },
            }
          : {}),
        observed_name: live.name,
        ...(uncertainWrite ? { recovered_after_uncertain_write: true } : {}),
        last_verification: freshVerification(
          direction === "apply"
            ? "requested_name_observed"
            : "baseline_name_observed",
        ),
      },
    );
  }
  if (live.name === previousName) {
    return finishWithoutEffect(ctx, change, "previous_name_still_present", {
      observed_name: live.name,
    });
  }
  return ctx.finishNative(change, "conflict", undefined, {
    observed_name: live.name,
    conflict_reason: "dashboard_changed_since",
    last_verification: freshVerification("dashboard_changed_since"),
  });
}

async function getDashboardUpdate(ctx, change) {
  if (
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned" ||
    change.status === "restored"
  ) {
    return ctx.publicStored(change);
  }
  if (["applying", "restoring", "uncertain"].includes(change.status)) {
    const direction = nativeIntentDirection(change) ?? "apply";
    return reconcileDashboardUpdate(
      ctx,
      change,
      direction,
      change.write_intent?.acknowledged !== true,
    );
  }
  let live;
  try {
    live = await ctx.client.getDashboard(change.dashboard_id);
  } catch (error) {
    return publicDashboardChange(change, {
      verification: failedVerification(error),
    });
  }
  if (change.status === "conflict") {
    return publicDashboardChange(change, {
      ...(live ? { observedName: live.name } : {}),
      verification: freshVerification(
        live === null
          ? "dashboard_missing"
          : (change.conflict_reason ?? "conflict"),
      ),
    });
  }
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  return publicDashboardChange(change, {
    observedName: live.name,
    verification: freshVerification(
      live.name === change.applied_snapshot?.name
        ? "applied_name_observed"
        : "dashboard_changed_since",
    ),
  });
}

async function reconcileDashboardDeleteApply(ctx, change, uncertainWrite) {
  let live;
  try {
    live = await ctx.client.getDashboard(change.dashboard_id);
  } catch (error) {
    return ctx.finishNative(change, "uncertain", undefined, {
      last_verification: failedVerification(error),
    });
  }
  if (live === null) {
    return ctx.finishNative(change, "applied", undefined, {
      delete_confirmed: true,
      ...(uncertainWrite ? { recovered_after_uncertain_write: true } : {}),
      last_verification: freshVerification("deleted_dashboard_absent"),
    });
  }
  const observed = dashboardSnapshot(live);
  return sameDashboardStructure(observed, change.baseline_snapshot)
    ? finishWithoutEffect(ctx, change, "dashboard_still_present")
    : ctx.finishNative(change, "conflict", undefined, {
        observed_snapshot: observed,
        conflict_reason: "dashboard_changed_since",
        last_verification: freshVerification("dashboard_changed_since"),
      });
}

async function getDashboardDelete(ctx, change) {
  if (
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned"
  ) {
    return ctx.publicStored(change);
  }
  if (
    ["applying", "uncertain"].includes(change.status) &&
    nativeIntentDirection(change) === "apply"
  ) {
    return reconcileDashboardDeleteApply(
      ctx,
      change,
      change.write_intent?.acknowledged !== true,
    );
  }
  if (change.recreated_dashboard_id !== undefined) {
    let live;
    try {
      live = await ctx.client.getDashboard(change.recreated_dashboard_id);
    } catch (error) {
      return finishUnread(ctx, change, error, publicDashboardChange);
    }
    if (live === null) {
      if (change.status === "conflict" || change.status === "restored") {
        return publicDashboardChange(change, {
          verification: freshVerification("recreated_dashboard_missing"),
        });
      }
      return ctx.finishNative(change, "conflict", undefined, {
        recreation_complete: false,
        conflict_reason: "recreated_dashboard_missing",
        last_verification: freshVerification("recreated_dashboard_missing"),
      });
    }
    // NEVER mark incomplete multi-step recreation as restored!
    if (change.recreation_complete !== true) {
      if (change.status === "restoring") {
        return ctx.finishNative(change, "uncertain", undefined, {
          observed_snapshot: dashboardSnapshot(live),
          conflict_reason: "recreation_step_outcome_unknown",
          last_verification: freshVerification("partial_recreation_observed"),
        });
      }
      return publicDashboardChange(change, {
        verification: freshVerification("partial_recreation_observed"),
      });
    }
    await forgetReturnedShortcuts(ctx, change);
    return publicDashboardChange(change, {
      verification: freshVerification("recreated_dashboard_observed"),
    });
  }
  if (isPendingRestoreIntent(change)) {
    return recordUnknownDashboardCreate(
      ctx,
      change,
      change.restore_baseline_dashboard_ids,
      change.baseline_snapshot.name,
    );
  }
  return ctx.publicStored(change);
}

async function getDashboardColumnCreate(ctx, change) {
  if (
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned" ||
    change.status === "restored"
  ) {
    return ctx.publicStored(change);
  }
  if (change.created_column_id === undefined) {
    if (change.native_write_sent === true) {
      return recordUnknownColumnCreate(
        ctx,
        change,
        change.baseline_column_ids,
        change.requested_name,
      );
    }
    return ctx.publicStored(change);
  }
  let live;
  try {
    live = await ctx.client.getDashboardColumn(
      change.dashboard_id,
      change.created_column_id,
    );
  } catch (error) {
    return finishUnread(ctx, change, error, publicDashboardChange);
  }
  if (live === null) {
    if (isPendingRestoreIntent(change)) {
      return ctx.finishNative(change, "restored", undefined, {
        ...(change.write_intent?.acknowledged === false
          ? { recovered_after_uncertain_write: true }
          : {}),
        last_verification: freshVerification("created_column_absent"),
      });
    }
    if (change.status === "conflict") {
      return publicDashboardChange(change, {
        verification: freshVerification("created_column_missing"),
      });
    }
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "created_column_missing",
      last_verification: freshVerification("created_column_missing"),
    });
  }
  if (isPendingRestoreIntent(change)) {
    return finishWithoutEffect(ctx, change, "created_column_still_present", {
      observed_snapshot: columnSnapshot(live),
    });
  }
  if (change.status === "conflict") {
    return publicDashboardChange(change, {
      verification: freshVerification(change.conflict_reason ?? "conflict"),
    });
  }
  if (isPendingApplyIntent(change)) {
    return ctx.finishNative(change, "applied", undefined, {
      applied_snapshot: change.applied_snapshot ?? columnSnapshot(live),
      last_verification: freshVerification("created_column_observed"),
    });
  }
  return publicDashboardChange(change, {
    verification: freshVerification("created_column_observed"),
  });
}

async function reconcileDashboardColumnUpdate(
  ctx,
  change,
  direction,
  uncertainWrite,
) {
  let live;
  try {
    live = await ctx.client.getDashboardColumn(
      change.dashboard_id,
      change.column_id,
    );
  } catch (error) {
    return ctx.finishNative(change, "uncertain", undefined, {
      last_verification: failedVerification(error),
    });
  }
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "column_missing",
      last_verification: freshVerification("column_missing"),
    });
  }
  const targetName =
    direction === "apply"
      ? change.requested_name
      : change.baseline_snapshot.name;
  const previousName =
    direction === "apply"
      ? change.baseline_snapshot.name
      : change.applied_snapshot?.name;
  const exactMatch = live.name === targetName;
  const normalizedMatch =
    isHubNormalizedDashboardName(targetName, live.name) &&
    (!uncertainWrite || live.name !== previousName);
  if (exactMatch || normalizedMatch) {
    return ctx.finishNative(
      change,
      direction === "apply" ? "applied" : "restored",
      undefined,
      {
        ...(direction === "apply"
          ? {
              applied_snapshot: {
                dashboard_id: change.dashboard_id,
                id: change.column_id,
                name: live.name,
              },
            }
          : {}),
        ...(direction === "apply" && normalizedMatch
          ? {
              hub_normalized_name: {
                requested: targetName,
                stored: live.name,
              },
            }
          : {}),
        observed_name: live.name,
        ...(uncertainWrite ? { recovered_after_uncertain_write: true } : {}),
        last_verification: freshVerification(
          direction === "apply"
            ? "requested_name_observed"
            : "baseline_name_observed",
        ),
      },
    );
  }
  if (live.name === previousName) {
    return finishWithoutEffect(ctx, change, "previous_name_still_present", {
      observed_name: live.name,
    });
  }
  return ctx.finishNative(change, "conflict", undefined, {
    observed_name: live.name,
    conflict_reason: "column_changed_since",
    last_verification: freshVerification("column_changed_since"),
  });
}

async function getDashboardColumnUpdate(ctx, change) {
  if (
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned" ||
    change.status === "restored"
  ) {
    return ctx.publicStored(change);
  }
  if (["applying", "restoring", "uncertain"].includes(change.status)) {
    const direction = nativeIntentDirection(change) ?? "apply";
    return reconcileDashboardColumnUpdate(
      ctx,
      change,
      direction,
      change.write_intent?.acknowledged !== true,
    );
  }
  let live;
  try {
    live = await ctx.client.getDashboardColumn(
      change.dashboard_id,
      change.column_id,
    );
  } catch (error) {
    return publicDashboardChange(change, {
      verification: failedVerification(error),
    });
  }
  if (change.status === "conflict") {
    return publicDashboardChange(change, {
      ...(live ? { observedName: live.name } : {}),
      verification: freshVerification(
        live === null
          ? "column_missing"
          : (change.conflict_reason ?? "conflict"),
      ),
    });
  }
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "column_missing",
      last_verification: freshVerification("column_missing"),
    });
  }
  return publicDashboardChange(change, {
    observedName: live.name,
    verification: freshVerification(
      live.name === change.applied_snapshot?.name
        ? "applied_name_observed"
        : "column_changed_since",
    ),
  });
}

async function reconcileDashboardColumnDeleteApply(
  ctx,
  change,
  uncertainWrite,
) {
  let live;
  try {
    live = await ctx.client.getDashboardColumn(
      change.dashboard_id,
      change.column_id,
    );
  } catch (error) {
    return ctx.finishNative(change, "uncertain", undefined, {
      last_verification: failedVerification(error),
    });
  }
  if (live === null) {
    return ctx.finishNative(change, "applied", undefined, {
      delete_confirmed: true,
      ...(uncertainWrite ? { recovered_after_uncertain_write: true } : {}),
      last_verification: freshVerification("deleted_column_absent"),
    });
  }
  const observed = columnSnapshot(live);
  return sameColumnStructure(observed, change.baseline_snapshot)
    ? finishWithoutEffect(ctx, change, "column_still_present")
    : ctx.finishNative(change, "conflict", undefined, {
        observed_snapshot: observed,
        conflict_reason: "column_changed_since",
        last_verification: freshVerification("column_changed_since"),
      });
}

async function getDashboardColumnDelete(ctx, change) {
  if (
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned"
  ) {
    return ctx.publicStored(change);
  }
  if (
    ["applying", "uncertain"].includes(change.status) &&
    nativeIntentDirection(change) === "apply"
  ) {
    return reconcileDashboardColumnDeleteApply(
      ctx,
      change,
      change.write_intent?.acknowledged !== true,
    );
  }
  if (change.recreated_column_id !== undefined) {
    let live;
    try {
      live = await ctx.client.getDashboardColumn(
        change.dashboard_id,
        change.recreated_column_id,
      );
    } catch (error) {
      return finishUnread(ctx, change, error, publicDashboardChange);
    }
    if (live === null) {
      if (change.status === "conflict" || change.status === "restored") {
        return publicDashboardChange(change, {
          verification: freshVerification("recreated_column_missing"),
        });
      }
      return ctx.finishNative(change, "conflict", undefined, {
        recreation_complete: false,
        conflict_reason: "recreated_column_missing",
        last_verification: freshVerification("recreated_column_missing"),
      });
    }
    if (change.recreation_complete !== true) {
      if (change.status === "restoring") {
        return ctx.finishNative(change, "uncertain", undefined, {
          observed_snapshot: columnSnapshot(live),
          conflict_reason: "recreation_step_outcome_unknown",
          last_verification: freshVerification("partial_recreation_observed"),
        });
      }
      return publicDashboardChange(change, {
        verification: freshVerification("partial_recreation_observed"),
      });
    }
    return publicDashboardChange(change, {
      verification: freshVerification("recreated_column_observed"),
    });
  }
  if (isPendingRestoreIntent(change)) {
    return recordUnknownColumnCreate(
      ctx,
      change,
      change.restore_baseline_column_ids,
      change.baseline_snapshot.name,
    );
  }
  return ctx.publicStored(change);
}

async function getDashboardWidgetCreate(ctx, change) {
  if (
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned" ||
    change.status === "restored"
  ) {
    return ctx.publicStored(change);
  }
  if (change.created_widget_id === undefined) {
    if (change.native_write_sent === true) {
      return recordUnknownWidgetCreate(
        ctx,
        change,
        change.baseline_widget_ids,
        change.requested_widget,
      );
    }
    return ctx.publicStored(change);
  }
  let live;
  try {
    live = await ctx.client.getDashboardWidget(
      change.dashboard_id,
      change.created_widget_id,
    );
  } catch (error) {
    return finishUnread(ctx, change, error, publicDashboardChange);
  }
  if (live === null) {
    if (isPendingRestoreIntent(change)) {
      return ctx.finishNative(change, "restored", undefined, {
        ...(change.write_intent?.acknowledged === false
          ? { recovered_after_uncertain_write: true }
          : {}),
        last_verification: freshVerification("created_widget_absent"),
      });
    }
    if (change.status === "conflict") {
      return publicDashboardChange(change, {
        verification: freshVerification("created_widget_missing"),
      });
    }
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "created_widget_missing",
      last_verification: freshVerification("created_widget_missing"),
    });
  }
  if (isPendingRestoreIntent(change)) {
    return finishWithoutEffect(ctx, change, "created_widget_still_present", {
      observed_snapshot: widgetSnapshot(live),
    });
  }
  if (change.status === "conflict") {
    return publicDashboardChange(change, {
      verification: freshVerification(change.conflict_reason ?? "conflict"),
    });
  }
  if (isPendingApplyIntent(change)) {
    return ctx.finishNative(change, "applied", undefined, {
      applied_snapshot: change.applied_snapshot ?? widgetSnapshot(live),
      last_verification: freshVerification("created_widget_observed"),
    });
  }
  return publicDashboardChange(change, {
    verification: freshVerification("created_widget_observed"),
  });
}

async function reconcileDashboardWidgetUpdate(
  ctx,
  change,
  direction,
  uncertainWrite,
) {
  let live;
  try {
    live = await ctx.client.getDashboardWidget(
      change.dashboard_id,
      change.widget_id,
    );
  } catch (error) {
    return ctx.finishNative(change, "uncertain", undefined, {
      last_verification: failedVerification(error),
    });
  }
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_missing",
      last_verification: freshVerification("widget_missing"),
    });
  }
  const seen = await seenWidget(ctx, change, live);
  const expected =
    direction === "apply" ? change.requested_widget : change.baseline_snapshot;
  const previous =
    direction === "apply" ? change.baseline_snapshot : change.applied_snapshot;
  const expectedName = expected.name ?? "";
  const exact = seen.find((widget) => sameWidgetContent(widget, expected));
  const normalized =
    uncertainWrite && previous && isSeen(seen, previous)
      ? undefined
      : seen.find(
          (widget) =>
            sameWidgetPayloadAndType(widget, expected) &&
            isHubNormalizedDashboardName(expectedName, widget.name),
        );
  const matched = exact ?? normalized;
  if (matched) {
    return ctx.finishNative(
      change,
      direction === "apply" ? "applied" : "restored",
      undefined,
      {
        ...(direction === "apply" ? { applied_snapshot: matched } : {}),
        ...(direction === "apply" && matched !== exact
          ? {
              hub_normalized_name: {
                requested: expectedName,
                stored: matched.name,
              },
            }
          : {}),
        observed_snapshot: seen[0],
        ...(uncertainWrite ? { recovered_after_uncertain_write: true } : {}),
        last_verification: freshVerification(
          direction === "apply"
            ? "requested_widget_observed"
            : "baseline_widget_observed",
        ),
      },
    );
  }
  if (previous && isSeen(seen, previous)) {
    return finishWithoutEffect(ctx, change, "previous_widget_still_present", {
      observed_snapshot: seen[0],
    });
  }
  return ctx.finishNative(change, "conflict", undefined, {
    observed_snapshot: seen[0],
    conflict_reason: "widget_changed_since",
    last_verification: freshVerification("widget_changed_since"),
  });
}

async function getDashboardWidgetUpdate(ctx, change) {
  if (
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned" ||
    change.status === "restored"
  ) {
    return ctx.publicStored(change);
  }
  if (["applying", "restoring", "uncertain"].includes(change.status)) {
    const direction = nativeIntentDirection(change) ?? "apply";
    return reconcileDashboardWidgetUpdate(
      ctx,
      change,
      direction,
      change.write_intent?.acknowledged !== true,
    );
  }
  let live;
  try {
    live = await ctx.client.getDashboardWidget(
      change.dashboard_id,
      change.widget_id,
    );
  } catch (error) {
    return publicDashboardChange(change, {
      verification: failedVerification(error),
    });
  }
  if (change.status === "conflict") {
    return publicDashboardChange(change, {
      verification: freshVerification(
        live === null
          ? "widget_missing"
          : (change.conflict_reason ?? "conflict"),
      ),
    });
  }
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_missing",
      last_verification: freshVerification("widget_missing"),
    });
  }
  const seen = await seenWidget(ctx, change, live);
  return publicDashboardChange(change, {
    verification: freshVerification(
      change.applied_snapshot && isSeen(seen, change.applied_snapshot)
        ? "applied_widget_observed"
        : "widget_changed_since",
    ),
  });
}

async function reconcileDashboardWidgetDeleteApply(
  ctx,
  change,
  uncertainWrite,
) {
  let live;
  try {
    live = await ctx.client.getDashboardWidget(
      change.dashboard_id,
      change.widget_id,
    );
  } catch (error) {
    return ctx.finishNative(change, "uncertain", undefined, {
      last_verification: failedVerification(error),
    });
  }
  if (live === null) {
    return ctx.finishNative(change, "applied", undefined, {
      delete_confirmed: true,
      ...(uncertainWrite ? { recovered_after_uncertain_write: true } : {}),
      last_verification: freshVerification("deleted_widget_absent"),
    });
  }
  const observed = widgetSnapshot(live);
  return isWidgetToDelete(observed, change)
    ? finishWithoutEffect(ctx, change, "widget_still_present")
    : ctx.finishNative(change, "conflict", undefined, {
        observed_snapshot: observed,
        conflict_reason: "widget_changed_since",
        last_verification: freshVerification("widget_changed_since"),
      });
}

async function getDashboardWidgetDelete(ctx, change) {
  if (
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned"
  ) {
    return ctx.publicStored(change);
  }
  if (
    ["applying", "uncertain"].includes(change.status) &&
    nativeIntentDirection(change) === "apply"
  ) {
    return reconcileDashboardWidgetDeleteApply(
      ctx,
      change,
      change.write_intent?.acknowledged !== true,
    );
  }
  if (change.recreated_widget_id !== undefined) {
    let live;
    try {
      live = await ctx.client.getDashboardWidget(
        change.dashboard_id,
        change.recreated_widget_id,
      );
    } catch (error) {
      return finishUnread(ctx, change, error, publicDashboardChange);
    }
    if (live === null) {
      if (change.status === "conflict" || change.status === "restored") {
        return publicDashboardChange(change, {
          verification: freshVerification("recreated_widget_missing"),
        });
      }
      return ctx.finishNative(change, "conflict", undefined, {
        conflict_reason: "recreated_widget_missing",
        last_verification: freshVerification("recreated_widget_missing"),
      });
    }
    if (isPendingRestoreIntent(change)) {
      return ctx.finishNative(change, "restored", undefined, {
        recreated_snapshot: widgetSnapshot(live),
        last_verification: freshVerification("recreated_widget_observed"),
      });
    }
    return publicDashboardChange(change, {
      verification: freshVerification("recreated_widget_observed"),
    });
  }
  if (isPendingRestoreIntent(change)) {
    return recordUnknownWidgetCreate(
      ctx,
      change,
      change.restore_baseline_widget_ids,
      change.baseline_snapshot,
    );
  }
  return ctx.publicStored(change);
}

async function reconcileDashboardWidgetMove(
  ctx,
  change,
  direction,
  uncertainWrite,
) {
  let live;
  try {
    live = await ctx.client.getDashboard(change.dashboard_id);
  } catch (error) {
    return ctx.finishNative(change, "uncertain", undefined, {
      last_verification: failedVerification(error),
    });
  }
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  const expectedColumns =
    direction === "apply" ? change.target_columns : change.baseline_columns;
  const previousColumns =
    direction === "apply"
      ? change.baseline_columns
      : (change.applied_columns ?? change.target_columns);
  if (sameColumnsLayout(live, expectedColumns)) {
    return ctx.finishNative(
      change,
      direction === "apply" ? "applied" : "restored",
      undefined,
      {
        ...(direction === "apply"
          ? { applied_columns: structuredClone(expectedColumns) }
          : {}),
        ...(uncertainWrite ? { recovered_after_uncertain_write: true } : {}),
        last_verification: freshVerification(
          direction === "apply"
            ? "requested_layout_observed"
            : "baseline_layout_observed",
        ),
      },
    );
  }
  if (sameColumnsLayout(live, previousColumns)) {
    return finishWithoutEffect(ctx, change, "previous_layout_still_present");
  }
  for (const { column_id: columnId } of change.baseline_columns ?? []) {
    if (!live.columns.some(({ id }) => id === columnId)) {
      return ctx.finishNative(change, "conflict", undefined, {
        conflict_reason: "column_missing",
        last_verification: freshVerification("column_missing"),
      });
    }
  }
  const hasWidget = live.columns.some((column) =>
    column.widgets.some(({ id }) => id === change.widget_id),
  );
  if (!hasWidget) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_missing",
      last_verification: freshVerification("widget_missing"),
    });
  }
  return ctx.finishNative(change, "conflict", undefined, {
    conflict_reason: "dashboard_layout_changed_since",
    last_verification: freshVerification("dashboard_layout_changed_since"),
  });
}

async function getDashboardWidgetMove(ctx, change) {
  if (
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned" ||
    change.status === "restored"
  ) {
    return ctx.publicStored(change);
  }
  if (["applying", "restoring", "uncertain"].includes(change.status)) {
    const direction = nativeIntentDirection(change) ?? "apply";
    return reconcileDashboardWidgetMove(
      ctx,
      change,
      direction,
      change.write_intent?.acknowledged !== true,
    );
  }
  let live;
  try {
    live = await ctx.client.getDashboard(change.dashboard_id);
  } catch (error) {
    return publicDashboardChange(change, {
      verification: failedVerification(error),
    });
  }
  if (change.status === "conflict") {
    return publicDashboardChange(change, {
      verification: freshVerification(
        live === null
          ? "dashboard_missing"
          : (change.conflict_reason ?? "conflict"),
      ),
    });
  }
  if (live === null) {
    return publicDashboardChange(change, {
      verification: freshVerification("dashboard_missing"),
    });
  }
  return publicDashboardChange(change, {
    verification: freshVerification(
      change.applied_columns && sameColumnsLayout(live, change.applied_columns)
        ? "applied_layout_observed"
        : "dashboard_layout_changed_since",
    ),
  });
}

// ---- Restore (Undo) --------------------------------------------------------

// ---- Objects put back under new ids ------------------------------------------

const DELETION_KINDS = new Set([
  DASHBOARD_DELETE,
  DASHBOARD_COLUMN_DELETE,
  DASHBOARD_WIDGET_DELETE,
]);

// An undone deletion puts its dashboard, column or widgets back under new ids.
// The undo of an earlier change follows them there. Deletions are taken in the
// order they were undone: each knows the ids that held when it was, and keeps
// them, as the others are followed by them. A shortcut leads to a dashboard
// from any other one, so what it leads to is followed in every change, and the
// shortcuts a deletion took a dashboard out of are followed to where they are.
function followRecreated(change, stored) {
  if (change.native_write_sent !== true) return change;
  const deletions = undoneDeletions(stored).filter(
    ({ home_ref: homeRef }) => homeRef === change.home_ref,
  );
  if (deletions.length === 0) return change;
  const followed = {
    ...(isUndoneDeletion(change)
      ? change
      : withFollowedIds(change, change, deletions)),
    ...(change.removed_shortcuts
      ? { removed_shortcuts: removedShortcuts(change, deletions) }
      : {}),
  };
  return withReturnedShortcuts(
    withShortcutsTo(followed, recreatedDashboards(deletions)),
    deletions,
  );
}

// A change, or a part of it, with the ids that what it names has now.
function withFollowedIds(part, change, deletions, listed) {
  let followed = part;
  for (const deletion of deletions) {
    if (
      deletion.dashboard_id ===
        (followed.dashboard_id ?? followed.created_dashboard_id) &&
      isAppliedAfter(deletion, change)
    ) {
      followed = withNewIds(followed, recreatedIds(deletion), listed);
    }
  }
  return followed;
}

// The id each deleted dashboard has now, however often it was recreated.
function recreatedDashboards(deletions) {
  const now = {};
  for (const { dashboard_id: old, recreated_dashboard_id: id } of deletions) {
    if (id === undefined) continue;
    for (const earlier of Object.keys(now)) {
      if (now[earlier] === old) now[earlier] = id;
    }
    now[old] = id;
  }
  return now;
}

function withShortcutsTo(value, dashboards) {
  if (Object.keys(dashboards).length === 0) return value;
  if (Array.isArray(value)) {
    return value.map((entry) => withShortcutsTo(entry, dashboards));
  }
  if (!isRecord(value)) return value;
  if (value.type === "shortcut") {
    return withShortcutIds(
      value,
      shortcutIds(value).map((id) => dashboards[id] ?? id),
    );
  }
  return Object.fromEntries(
    Object.entries(value).map(([field, held]) => [
      field,
      withShortcutsTo(held, dashboards),
    ]),
  );
}

// ---- Shortcuts to a deleted dashboard ----------------------------------------

const HUB_REFUSED = "hub_refused";

// The shortcuts a deletion took its dashboard out of, as they are named now.
function removedShortcuts(deletion, deletions) {
  const dashboards = recreatedDashboards(deletions);
  return (deletion.removed_shortcuts ?? []).map((shortcut) =>
    withShortcutsTo(
      withFollowedIds(shortcut, deletion, deletions, "widget"),
      dashboards,
    ),
  );
}

// The list the hub left of a shortcut when it deleted this dashboard, under
// whichever id the shortcut names it.
function listWithout(shortcut, deletion, dashboards) {
  const { dashboard_id: old } = deletion;
  const gone = dashboards[old] ?? old;
  return shortcutIds(shortcut).filter((id) => id !== gone);
}

function isSameShortcut(widget, shortcut, ids) {
  return (
    widget?.type === "shortcut" &&
    widget.id === shortcut.id &&
    widget.dashboard_id === shortcut.dashboard_id &&
    isDeepStrictEqual(shortcutIds(widget), ids)
  );
}

const newestFirst = (deletions) =>
  deletions.toSorted((left, right) => (isAppliedAfter(left, right) ? -1 : 1));

// A change made between a deletion and its undo saw the shortcuts without the
// deleted dashboard. What its own undo compares with and puts back is with it,
// as the deletion is no more.
function withReturnedShortcuts(change, deletions) {
  const dashboards = recreatedDashboards(deletions);
  let returned = change;
  for (const deletion of newestFirst(deletions)) {
    if (!deletion.removed_shortcuts || !isAppliedAfter(change, deletion)) {
      continue;
    }
    for (const shortcut of removedShortcuts(deletion, deletions)) {
      if (
        shortcut.settled_at === undefined ||
        shortcut.reason === HUB_REFUSED ||
        changeApplicationTime(change) >= shortcut.settled_at
      ) {
        continue;
      }
      returned = withShortcutList(
        returned,
        shortcut,
        listWithout(shortcut, deletion, dashboards),
      );
    }
  }
  return returned;
}

function withShortcutList(value, shortcut, left) {
  if (Array.isArray(value)) {
    return value.map((entry) => withShortcutList(entry, shortcut, left));
  }
  if (!isRecord(value)) return value;
  if (value.type === "shortcut") {
    return isSameShortcut(value, shortcut, left)
      ? withShortcutIds(value, shortcutIds(shortcut))
      : value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([field, held]) => [
      field,
      withShortcutList(held, shortcut, left),
    ]),
  );
}

// A live widget as a change may have left it: as it is, and a shortcut also
// with the dashboards that later deletions took out of it and that are not
// back in it. A list that anyone else changed since is not taken for that.
async function seenWidget(ctx, change, live) {
  const widget = widgetSnapshot(live);
  if (widget.type !== "shortcut") return [widget];
  const stored = (await ctx.store.list()).filter(
    ({ home_ref: homeRef }) => homeRef === change.home_ref,
  );
  const undone = undoneDeletions(stored);
  const dashboards = recreatedDashboards(undone);
  let before = widget;
  for (const deletion of newestFirst(
    stored.filter(
      (other) =>
        other.kind === DASHBOARD_DELETE &&
        other.delete_confirmed === true &&
        isAppliedAfter(other, change),
    ),
  )) {
    const removed = removedShortcuts(deletion, undone).find((shortcut) =>
      isSameShortcut(
        before,
        shortcut,
        listWithout(shortcut, deletion, dashboards),
      ),
    );
    if (
      removed &&
      (removed.settled_at === undefined || removed.reason === HUB_REFUSED)
    ) {
      before = withShortcutIds(before, shortcutIds(removed));
    }
  }
  return before === widget ? [widget] : [widget, before];
}

const isSeen = (seen, expected) =>
  seen.some((widget) => sameWidgetContent(widget, expected));

// Puts the dashboard back into the shortcuts its deletion took it out of, one
// by one and only where the hub left the list; answers only when stopped. The
// same edit however often it arrives, so a lost one is read and sent again.
async function returnShortcuts(ctx, change) {
  for (const shortcut of change.removed_shortcuts ?? []) {
    if (shortcut.settled_at !== undefined) continue;
    const stopped = await returnShortcut(ctx, change, shortcut);
    if (stopped) return stopped;
  }
  return undefined;
}

async function returnShortcut(ctx, change, shortcut) {
  const settle = async (reason) => {
    if (reason) shortcut.reason = reason;
    shortcut.settled_at = new Date().toISOString();
    await ctx.store.save(change);
  };
  const { dashboard_id: dashboardId, id } = shortcut;
  const left = listWithout(shortcut, change, {
    [change.dashboard_id]: change.recreated_dashboard_id,
  });
  // What of the list is there now: a dashboard deleted since is not.
  const read = async () => {
    const live = await ctx.client.getDashboardWidget(dashboardId, id);
    if (live === null) return { reason: "widget_missing" };
    const seen = await seenWidget(ctx, change, live);
    const now = shortcutIds(seen[0]);
    const wanted = shortcutIds(shortcut).filter(
      (target) =>
        target === change.recreated_dashboard_id || now.includes(target),
    );
    if (
      isSameShortcut(seen[0], shortcut, wanted) ||
      (await isLeadingHereUndone(ctx, change, shortcut))
    ) {
      return {};
    }
    return isSameShortcut(seen.at(-1), shortcut, left)
      ? { live, wanted }
      : { reason: "changed_since" };
  };

  const { live, wanted, reason } = await read();
  if (!live) return settle(reason);
  let lostReply = null;
  try {
    await ctx.client.updateDashboardWidget(dashboardId, id, {
      name: live.name,
      kindKey: "shortcut",
      payload: { items: wanted.map((target) => ({ id: target })) },
    });
  } catch (error) {
    if (!isUncertainWriteError(error)) return settle(HUB_REFUSED);
    lostReply = error;
  }
  let after;
  try {
    after = await read();
  } catch (error) {
    return ctx.finishNative(change, "uncertain", undefined, {
      ...RECREATED_PARTS.incomplete,
      conflict_reason: RECREATED_PARTS.unknownReason,
      last_verification: failedVerification(lostReply ?? error),
    });
  }
  if (!after.live) return settle(after.reason);
  if (lostReply === null) return settle(HUB_REFUSED);
  return finishWithoutEffect(ctx, change, "shortcut_not_back_yet", {
    ...RECREATED_PARTS.incomplete,
    conflict_reason: RECREATED_PARTS.unknownReason,
  });
}

// Whether the edit that led this shortcut to the dashboard was itself undone
// after the deletion: then there is nothing to put back.
async function isLeadingHereUndone(ctx, deletion, shortcut) {
  const stored = await ctx.store.list();
  return stored.some((other) => {
    if (
      other.kind !== DASHBOARD_WIDGET_UPDATE ||
      other.home_ref !== deletion.home_ref ||
      other.status !== "restored" ||
      !isAppliedAfter(deletion, other) ||
      other.history.at(-1).at < changeApplicationTime(deletion)
    ) {
      return false;
    }
    const { baseline_snapshot: before } = followRecreated(other, stored);
    return (
      before.id === shortcut.id &&
      before.dashboard_id === shortcut.dashboard_id &&
      !shortcutIds(before).includes(deletion.recreated_dashboard_id)
    );
  });
}

// A shortcut named as not back may be since: with the undo of a later change,
// or by hand. It is not named any longer; nothing is sent.
async function forgetReturnedShortcuts(ctx, change) {
  if (skippedShortcuts(change).length === 0) return;
  const deletions = undoneDeletions(await ctx.store.list()).filter(
    ({ home_ref: homeRef }) => homeRef === change.home_ref,
  );
  const id = recreatedDashboards(deletions)[change.dashboard_id];
  change.removed_shortcuts = removedShortcuts(change, deletions);
  let changed = false;
  for (const shortcut of change.removed_shortcuts) {
    if (shortcut.reason === undefined) continue;
    const live = await ctx.client
      .getDashboardWidget(shortcut.dashboard_id, shortcut.id)
      .catch(() => null);
    if (live?.type === "shortcut" && shortcutIds(live).includes(id)) {
      shortcut.reason = undefined;
      changed = true;
    }
  }
  if (changed) await ctx.store.save(change);
}

// A deletion saved before it remembered the shortcuts cannot put them back, nor
// say which they were: only that some other dashboard has one that does not
// lead here.
async function mayMissShortcuts(ctx, change) {
  const id = change.recreated_dashboard_id;
  return (await ctx.client.getDashboards()).some(
    (dashboard) =>
      dashboard.id !== id &&
      widgetsOf(dashboard).some(
        (widget) =>
          widget.type === "shortcut" && !shortcutIds(widget).includes(id),
      ),
  );
}

function isUndoneDeletion({ kind, write_intent: intent }) {
  return DELETION_KINDS.has(kind) && intent?.direction === "restore";
}

// The undo of a later deletion that has not put everything back yet, on a
// dashboard of this change or with a shortcut there. It builds on what this
// change did, so this one waits.
function unfinishedUndoAfter(change, stored) {
  if (
    change.native_write_sent !== true ||
    ["not_applied", "not_owned", "restored"].includes(change.status)
  ) {
    return undefined;
  }
  const deletions = undoneDeletions(stored).filter(
    ({ home_ref: homeRef }) => homeRef === change.home_ref,
  );
  const now = recreatedDashboards(deletions);
  const dashboardsOf = ({ removed_shortcuts: shortcuts = [], ...own }) =>
    [own.dashboard_id ?? own.created_dashboard_id]
      .concat(shortcuts.map(({ dashboard_id: id }) => id))
      .map((id) => now[id] ?? id);
  const touched = new Set(dashboardsOf(change));
  return deletions.find(
    (deletion) =>
      isAppliedAfter(deletion, change) &&
      (isPendingRestoreIntent(deletion) ||
        [RECREATED_PARTS.refusedReason, PART_TWICE].includes(
          deletion.conflict_reason,
        )) &&
      dashboardsOf(deletion).some((id) => touched.has(id)),
  );
}

// Brings a stored change to the ids its objects have now, and answers with the
// unfinished undo it has to wait for, if there is one.
async function followStored(ctx, change) {
  const stored = await ctx.store.list();
  Object.assign(change, followRecreated(change, stored));
  return unfinishedUndoAfter(change, stored);
}

const finishUndoNext = ({ id }) => ({
  tool: "restore_native_change",
  arguments: { change_ref: `spruthub-change://native/${id}` },
});

// What this change made is not on the hub, or only partly, until that undo is
// finished: comparing them now would settle it wrongly.
function lookWhileUndoing(ctx, change, unfinished) {
  return {
    ...ctx.publicStored(change),
    message:
      "As stored, not compared with the hub: the undo of a later deletion is not finished, so what this change did may not be back yet. Finish it first, as next leads to.",
    next: finishUndoNext(unfinished),
  };
}

function waitForUndo(ctx, change, unfinished) {
  return {
    ...ctx.publicStored(change),
    restore_outcome: {
      status: "skipped",
      reason: "waits_for_undo",
      message:
        "Nothing was sent: the undo of a later deletion is not finished and still needs what this change did. Finish it first, as next leads to, then restore this change again.",
    },
    next: finishUndoNext(unfinished),
  };
}

function undoneDeletions(stored) {
  return stored
    .filter(isUndoneDeletion)
    .toSorted((left, right) =>
      left.write_intent.at.localeCompare(right.write_intent.at),
    );
}

async function listFollowed(ctx) {
  const stored = await ctx.store.list();
  const undone = undoneDeletions(stored);
  return stored
    .filter(({ kind }) => isDashboardChangeKind(kind))
    .map((change) => followRecreated(change, undone));
}

// The new ids of what the undo of a deletion has put back so far, by old id.
function recreatedIds(deletion) {
  const { kind, baseline_snapshot: before } = deletion;
  const ids = { dashboard: new Map(), column: new Map(), widget: new Map() };
  const note = (type, id, createdId) => {
    if (createdId !== undefined) ids[type].set(id, createdId);
  };
  const noteWidgets = (widgets, steps) => {
    for (const [index, step] of (steps ?? []).entries()) {
      note("widget", widgets[index].id, step.created_id);
    }
  };
  if (kind === DASHBOARD_DELETE) {
    note("dashboard", deletion.dashboard_id, deletion.recreated_dashboard_id);
    for (const [index, step] of (deletion.recreation_plan ?? []).entries()) {
      note("column", before.columns[index].id, step.created_id);
      noteWidgets(before.columns[index].widgets, step.widgets);
    }
  } else if (kind === DASHBOARD_COLUMN_DELETE) {
    note("column", deletion.column_id, deletion.recreated_column_id);
    noteWidgets(before.widgets, deletion.recreation_widgets);
  } else {
    note("widget", deletion.widget_id, deletion.recreated_widget_id);
  }
  return ids;
}

const ID_FIELDS = {
  dashboard_id: "dashboard",
  created_dashboard_id: "dashboard",
  column_id: "column",
  source_column_id: "column",
  created_column_id: "column",
  widget_id: "widget",
  created_widget_id: "widget",
};
const LISTED_IDS = {
  columns: "column",
  created_columns: "column",
  widgets: "widget",
};

// A copy of a stored change, or of a part of it, with the new ids. The content
// of a widget is left as it is: of all widgets only shortcuts name dashboards
// and none names columns or widgets, see withShortcutsTo.
function withNewIds(value, ids, listed) {
  if (Array.isArray(value)) {
    return value.map((entry) => withNewIds(entry, ids, listed));
  }
  if (!isRecord(value)) return value;
  const own = isRecord(value.payload) ? "widget" : listed;
  return Object.fromEntries(
    Object.entries(value).map(([field, held]) => {
      const type = field === "id" ? own : ID_FIELDS[field];
      if (type) return [field, ids[type].get(held) ?? held];
      if (["payload", "removed_shortcuts"].includes(field))
        return [field, held];
      if (typeof held === "string" && field.endsWith("ref")) {
        return [field, withNewRef(held, ids)];
      }
      return [field, withNewIds(held, ids, LISTED_IDS[field])];
    }),
  );
}

function withNewRef(ref, ids) {
  return ref.replace(
    /\/dashboard\/(\d+)(?:\/(column|widget)\/(\d+))?$/,
    (_, dashboardId, type, id) =>
      `/dashboard/${ids.dashboard.get(Number(dashboardId)) ?? dashboardId}${
        type ? `/${type}/${ids[type].get(Number(id)) ?? id}` : ""
      }`,
  );
}

async function findLaterAppliedChange(ctx, change, kinds) {
  const stored = await listFollowed(ctx);
  const kindSet = new Set(kinds);
  return latestApplied(
    stored.filter(
      (other) =>
        other.id !== change.id &&
        other.home_ref === change.home_ref &&
        other.target_ref === change.target_ref &&
        kindSet.has(other.kind) &&
        other.status === "applied" &&
        isAppliedAfter(other, change),
    ),
  );
}

async function findLaterAppliedDashboardLayoutChange(ctx, change) {
  const stored = await listFollowed(ctx);
  const affectedColumnIds = new Set(
    (change.baseline_columns ?? []).map(({ column_id }) => column_id),
  );
  // A widget that came and went since left the layout as it was.
  const cameSince = (widgetId) =>
    !widgetsOf({ columns: change.applied_columns }).some(
      ({ id }) => id === widgetId,
    );
  return latestApplied(
    stored.filter((other) => {
      if (
        other.id === change.id ||
        other.home_ref !== change.home_ref ||
        other.dashboard_id !== change.dashboard_id ||
        other.status !== "applied" ||
        !isAppliedAfter(other, change)
      ) {
        return false;
      }
      if (other.kind === DASHBOARD_DELETE) return true;
      if (
        other.kind === DASHBOARD_WIDGET_DELETE &&
        cameSince(other.widget_id)
      ) {
        return false;
      }
      if (
        other.kind === DASHBOARD_WIDGET_CREATE ||
        other.kind === DASHBOARD_WIDGET_DELETE ||
        other.kind === DASHBOARD_COLUMN_DELETE
      ) {
        return affectedColumnIds.has(other.column_id);
      }
      if (other.kind === DASHBOARD_WIDGET_MOVE) {
        return (
          affectedColumnIds.has(other.source_column_id) ||
          affectedColumnIds.has(other.column_id) ||
          (other.baseline_columns ?? []).some(({ column_id }) =>
            affectedColumnIds.has(column_id),
          )
        );
      }
      return false;
    }),
  );
}

export async function restoreDashboardChange(ctx, change) {
  if (change.status === "restored") {
    await forgetReturnedShortcuts(ctx, change);
    return ctx.publicStored(change);
  }
  const unfinished = await followStored(ctx, change);
  // Single shared pre-write gate across all 10 dashboard operations:
  // prepared, hub-refused not_applied, or pre-write conflict (native_write_sent=false)
  // must NEVER write to the hub or recreate/overwrite owner state.
  if (
    change.native_write_sent !== true ||
    change.status === "prepared" ||
    change.status === "not_applied" ||
    change.status === "not_owned"
  ) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "change_was_not_applied",
      last_verification: freshVerification("change_was_not_applied"),
    });
  }
  if (unfinished) return waitForUndo(ctx, change, unfinished);
  // Unconfirmed apply gate: reconcile apply first before any restore write.
  const ownedPartialDashboard =
    change.kind === DASHBOARD_CREATE &&
    change.creation_owned === true &&
    change.created_dashboard_id !== undefined;
  if (!ownedPartialDashboard) {
    const settled = await settleApplyBeforeUndo(ctx, change, () =>
      getDashboardChange(ctx, change),
    );
    if (settled) return settled;
  }
  switch (change.kind) {
    case DASHBOARD_CREATE:
      return restoreDashboardCreate(ctx, change);
    case DASHBOARD_UPDATE:
      return restoreDashboardUpdate(ctx, change);
    case DASHBOARD_DELETE:
      return restoreDashboardDelete(ctx, change);
    case DASHBOARD_COLUMN_CREATE:
      return restoreDashboardColumnCreate(ctx, change);
    case DASHBOARD_COLUMN_UPDATE:
      return restoreDashboardColumnUpdate(ctx, change);
    case DASHBOARD_COLUMN_DELETE:
      return restoreDashboardColumnDelete(ctx, change);
    case DASHBOARD_WIDGET_CREATE:
      return restoreDashboardWidgetCreate(ctx, change);
    case DASHBOARD_WIDGET_UPDATE:
      return restoreDashboardWidgetUpdate(ctx, change);
    case DASHBOARD_WIDGET_DELETE:
      return restoreDashboardWidgetDelete(ctx, change);
    case DASHBOARD_WIDGET_MOVE:
      return restoreDashboardWidgetMove(ctx, change);
    default:
      throw new SprutHubError(
        "unsupported_native_operation",
        "This native operation is not supported.",
      );
  }
}

async function restoreDashboardCreate(ctx, change) {
  if (
    change.creation_owned !== true ||
    change.created_dashboard_id === undefined
  ) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "dashboard_creation_not_confirmed",
      last_verification: freshVerification("dashboard_creation_not_confirmed"),
    });
  }
  const live = await ctx.client.getDashboard(change.created_dashboard_id);
  if (live === null) {
    if (isPendingRestoreIntent(change)) {
      return ctx.finishNative(change, "restored", undefined, {
        recovered_after_uncertain_write: true,
        last_verification: freshVerification("created_dashboard_absent"),
      });
    }
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "created_dashboard_missing",
      last_verification: freshVerification("created_dashboard_missing"),
    });
  }
  const totalWidgets = live.columns.reduce(
    (sum, column) => sum + column.widgets.length,
    0,
  );
  if (totalWidgets > 0) {
    return ctx.finishNative(change, "conflict", undefined, {
      observed_snapshot: dashboardSnapshot(live),
      conflict_reason: "dashboard_not_empty",
      last_verification: freshVerification("dashboard_not_empty"),
    });
  }
  // A column whose request was lost may be there, and twice once sent again.
  const lost = (change.column_steps ?? []).filter(
    ({ status, resent }) => status === "sent" || resent,
  );
  const own = columnsBesideCreated(change, live)?.every((column) =>
    lost.some(({ name }) => matchesDashboardName(name, column.name)),
  );
  if (!own) {
    const later = await findLaterAppliedChange(
      ctx,
      { ...change, target_ref: change.created_dashboard_ref },
      [DASHBOARD_UPDATE, DASHBOARD_COLUMN_CREATE],
    );
    return ctx.finishNative(change, "conflict", undefined, {
      observed_snapshot: dashboardSnapshot(live),
      ...(later
        ? {
            conflict_reason: "later_owned_change",
            restore_first_change_id: later.id,
          }
        : { conflict_reason: "dashboard_changed_since" }),
      last_verification: freshVerification(
        later ? "later_owned_change" : "dashboard_changed_since",
      ),
    });
  }
  return deleteCreated(ctx, change, {
    send: () => ctx.client.deleteDashboard(change.created_dashboard_id),
    read: () => ctx.client.getDashboard(change.created_dashboard_id),
    absent: "created_dashboard_absent",
    stillPresent: "created_dashboard_still_present",
    refusedStatus:
      change.creation_complete === true ? "applied" : change.status,
  });
}

async function restoreDashboardUpdate(ctx, change) {
  if (!change.applied_snapshot) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "change_was_not_applied",
      last_verification: freshVerification("change_was_not_applied"),
    });
  }
  const live = await ctx.client.getDashboard(change.dashboard_id);
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  const pendingRestore = isPendingRestoreIntent(change);
  if (
    live.name === change.baseline_snapshot.name ||
    (pendingRestore &&
      live.name !== change.applied_snapshot.name &&
      isHubNormalizedDashboardName(change.baseline_snapshot.name, live.name))
  ) {
    return ctx.finishNative(change, "restored", undefined, {
      observed_name: live.name,
      ...(pendingRestore ? { recovered_after_uncertain_write: true } : {}),
      last_verification: freshVerification("baseline_name_observed"),
    });
  }
  if (live.name !== change.applied_snapshot.name) {
    const later = await findLaterAppliedChange(ctx, change, [DASHBOARD_UPDATE]);
    return ctx.finishNative(change, "conflict", undefined, {
      observed_name: live.name,
      ...(later
        ? {
            conflict_reason: "later_owned_change",
            restore_first_change_id: later.id,
          }
        : { conflict_reason: "dashboard_changed_since" }),
      last_verification: freshVerification(
        later ? "later_owned_change" : "dashboard_changed_since",
      ),
    });
  }
  return writeChange(ctx, change, "restore", {
    send: () =>
      ctx.client.updateDashboard(change.dashboard_id, {
        name: change.baseline_snapshot.name,
      }),
    settle: (lostReply) =>
      reconcileDashboardUpdate(ctx, change, "restore", lostReply !== null),
  });
}

function buildDashboardRecreationPlan(snapshot) {
  return snapshot.columns.map((column, columnIndex) => ({
    index: columnIndex,
    name: column.name,
    order: column.order,
    status: "pending",
    widgets: widgetRecreationSteps(column.widgets),
  }));
}

function widgetRecreationSteps(widgets) {
  return widgets.map((widget, widgetIndex) => ({
    index: widgetIndex,
    name: widget.name,
    order: widget.order,
    type: widget.type,
    payload: widget.payload,
    status: "pending",
  }));
}

// A part whose create lost its answer is told from what the hub holds now;
// answers only when that cannot be done, unless the owner was told what is
// there and the undo is asked on purpose to go on.
async function settleLostRecreation(ctx, change, step, part) {
  let observed;
  try {
    observed = await part.observe();
  } catch (error) {
    return ctx.finishNative(change, "uncertain", undefined, {
      ...part.incomplete,
      conflict_reason: part.unknownReason,
      last_verification: failedVerification(error),
    });
  }
  if (observed === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      ...part.incomplete,
      conflict_reason: part.missing,
      last_verification: freshVerification(part.missing),
    });
  }
  const added = part.beside(observed);
  if (settleLostPart(step, part, added)) return undefined;
  const toldOf = candidateRefs(change);
  const candidates = added.map(part.candidateOf);
  if (
    ctx.resendUnconfirmed === true &&
    candidates.every(({ ref }) => toldOf.has(ref))
  ) {
    change[part.others] = [
      ...(change[part.others] ?? []),
      ...added.map(({ id }) => id),
    ];
    sendPartAgain(step);
    return undefined;
  }
  return finishUnknownCreate(
    ctx,
    change,
    "part_beside_recreated_ones_observed",
    {
      ...part.incomplete,
      [part.candidates]: candidates,
      conflict_reason: part.unknownReason,
    },
  );
}

// What is on the dashboard beside the parts this undo has put back and those
// that were there before it or are known to be the owner's.
function besideRecreated(change, parts, steps, others) {
  const known = new Set([
    ...(change[others] ?? []),
    ...steps.map(({ created_id: id }) => id),
  ]);
  return parts.filter(({ id }) => !known.has(id));
}

function recreatedColumn(ctx, change, step) {
  const dashboardId = change.recreated_dashboard_id;
  const others = "restore_baseline_column_ids";
  return {
    ...RECREATED_PARTS,
    missing: "recreated_dashboard_missing",
    others,
    candidates: "candidate_columns",
    candidateOf: (column) => columnCandidate(ctx, dashboardId, column),
    observe: () => observedDashboard(ctx, dashboardId),
    send: () =>
      ctx.client.createDashboardColumn({
        dashboardId,
        ...(step.name !== "" ? { name: step.name } : {}),
        order: step.order,
      }),
    beside: ({ columns }) =>
      besideRecreated(change, columns, change.recreation_plan, others),
    isAlike: ({ name }) => matchesDashboardName(step.name, name),
    record: ({ id, name }) => {
      step.created_ref = dashboardColumnRef(ctx.hubSerial, dashboardId, id);
      change.recreated_columns.push({ ref: step.created_ref, id, name });
    },
  };
}

function recreatedWidget(ctx, change, step, column) {
  const others = "restore_baseline_widget_ids";
  return {
    ...RECREATED_PARTS,
    missing: column.missing,
    others,
    candidates: "candidate_widgets",
    candidateOf: (widget) => widgetCandidate(ctx, column.dashboardId, widget),
    observe: column.observe,
    send: () =>
      ctx.client.createDashboardWidget({
        dashboardId: column.dashboardId,
        columnId: column.id,
        ...(step.name !== "" ? { name: step.name } : {}),
        order: step.order,
        kindKey: step.type,
        payload: step.payload,
      }),
    beside: (dashboard) =>
      besideRecreated(
        change,
        widgetsOf(dashboard),
        change.recreation_widgets ??
          change.recreation_plan.flatMap(({ widgets }) => widgets),
        others,
      ),
    isAlike: (widget) =>
      sameWidgetContent(widget, step, { allowNormalizedName: true }),
    record: ({ id, name, type }) => {
      step.created_ref = dashboardWidgetRef(
        ctx.hubSerial,
        column.dashboardId,
        id,
      );
      change.recreated_widgets.push({
        ref: step.created_ref,
        id,
        column_ref: column.ref,
        name,
        type,
      });
    },
  };
}

// The last read of a recreation. A part that was sent again may be there
// twice: its first request was only late.
async function finishRecreation(
  ctx,
  change,
  parts,
  { observe, missing, result, snapshotOf = (observed) => observed },
) {
  const observed = await observe();
  if (observed === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      recreation_complete: false,
      conflict_reason: missing,
      last_verification: freshVerification(missing),
    });
  }
  const twice = {};
  for (const [step, part] of parts) {
    const alike = step.resent ? part.beside(observed).filter(part.isAlike) : [];
    if (alike.length > 0) twice[part.candidates] = alike.map(part.candidateOf);
  }
  if (Object.keys(twice).length > 0) {
    return ctx.finishNative(change, "conflict", undefined, {
      ...twice,
      recreation_complete: false,
      conflict_reason: PART_TWICE,
      last_verification: freshVerification(PART_TWICE),
    });
  }
  return ctx.finishNative(change, "restored", undefined, {
    recreation_complete: true,
    recreated_snapshot: snapshotOf(observed),
    last_verification: freshVerification(result),
  });
}

// What the widgets still to be put back may refer to; read once for all.
async function readWidgetTargets(ctx, steps) {
  const pending = steps.filter(({ status }) => status === "pending");
  return {
    catalog: pending.some(widgetNeedsHomeCatalog)
      ? await resolveHomeCatalog(ctx.client, ctx.hubSerial, { refresh: true })
      : null,
    dashboardIds: pending.some(widgetNeedsDashboardList)
      ? new Set((await ctx.client.listDashboards()).map(({ id }) => id))
      : null,
  };
}

// Puts the widgets of one column back; answers only when stopped.
async function recreateWidgets(ctx, change, targets, column) {
  for (const step of column.steps) {
    if (step.status !== "pending") continue;
    const missingRefs = findMissingWidgetRefs(
      targets.catalog,
      change.home_ref,
      step,
      targets.dashboardIds,
    );
    if (missingRefs.length > 0) {
      step.status = "skipped";
      step.missing_refs = missingRefs;
      change.skipped_widgets.push({
        column_name: column.name,
        widget_name: step.name,
        type: step.type,
        reason: "referenced_entity_missing",
        missing_refs: missingRefs,
      });
      await ctx.store.save(change);
      continue;
    }
    const stopped = await sendPart(
      ctx,
      change,
      step,
      recreatedWidget(ctx, change, step, column),
    );
    if (stopped) return stopped;
  }
  return undefined;
}

async function runDashboardDeleteRecreation(ctx, change) {
  const plan = change.recreation_plan ?? [];
  const dashboardId = change.recreated_dashboard_id;
  const observe = () => observedDashboard(ctx, dashboardId);
  const columnOf = (columnStep) => ({
    dashboardId,
    id: columnStep.created_id,
    ref: columnStep.created_ref,
    name: columnStep.name,
    steps: columnStep.widgets,
    missing: "recreated_dashboard_missing",
    observe,
  });
  const parts = plan.flatMap((columnStep) => [
    [columnStep, recreatedColumn(ctx, change, columnStep)],
    ...columnStep.widgets.map((step) => [
      step,
      recreatedWidget(ctx, change, step, columnOf(columnStep)),
    ]),
  ]);

  const lost = parts.find(([{ status }]) => status === "sent");
  const unsettled = lost && (await settleLostRecreation(ctx, change, ...lost));
  if (unsettled) return unsettled;
  resumeFilling(
    change,
    parts.map(([step]) => step),
    "restore",
  );

  const targets = await readWidgetTargets(
    ctx,
    plan.flatMap(({ widgets }) => widgets),
  );
  for (const columnStep of plan) {
    const stopped =
      (columnStep.status === "pending"
        ? await sendPart(
            ctx,
            change,
            columnStep,
            recreatedColumn(ctx, change, columnStep),
          )
        : undefined) ??
      (await recreateWidgets(ctx, change, targets, columnOf(columnStep)));
    if (stopped) return stopped;
  }
  const stopped = await returnShortcuts(ctx, change);
  if (stopped) return stopped;
  if (change.removed_shortcuts === undefined) {
    change.shortcuts_unknown = await mayMissShortcuts(ctx, change);
  }
  return finishRecreation(ctx, change, parts, {
    observe,
    missing: "recreated_dashboard_missing",
    result: "recreated_dashboard_observed",
  });
}

async function restoreDashboardDelete(ctx, change) {
  if (change.recreated_dashboard_id !== undefined) {
    if (change.recreation_complete === true) {
      return getDashboardDelete(ctx, change);
    }
    const liveParent = await ctx.client.getDashboard(
      change.recreated_dashboard_id,
    );
    if (liveParent === null) {
      return ctx.finishNative(change, "conflict", undefined, {
        recreation_complete: false,
        conflict_reason: "recreated_dashboard_missing",
        last_verification: freshVerification("recreated_dashboard_missing"),
      });
    }
    return runDashboardDeleteRecreation(ctx, change);
  }
  const settled = await settleSentUndo(ctx, change, () =>
    getDashboardDelete(ctx, change),
  );
  if (settled) return settled;
  if (change.delete_confirmed !== true) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "change_was_not_applied",
      last_verification: freshVerification("change_was_not_applied"),
    });
  }
  const existing = await ctx.client.getDashboard(change.dashboard_id);
  if (existing !== null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_still_present",
      last_verification: freshVerification("dashboard_still_present"),
    });
  }
  const beforeList = await ctx.client.listDashboards();
  change.restore_baseline_dashboard_ids = beforeList.map(({ id }) => id);
  const { name, order } = change.baseline_snapshot;
  return writeChange(ctx, change, "restore", {
    send: () => ctx.client.createDashboard({ name, order }),
    settle: async (lostReply, created) => {
      if (lostReply !== null) {
        return recordUnknownDashboardCreate(
          ctx,
          change,
          change.restore_baseline_dashboard_ids,
          name,
        );
      }
      change.recreated_dashboard_id = created.id;
      change.recreated_dashboard_ref = dashboardRef(ctx.hubSerial, created.id);
      change.recreation_complete = false;
      // Its shortcuts to itself, and those of the others, lead to the new id.
      const stored = await ctx.store.list();
      Object.assign(
        change,
        followRecreated(
          change,
          stored.filter(({ id }) => id !== change.id).concat(change),
        ),
      );
      change.recreation_plan = buildDashboardRecreationPlan(
        change.baseline_snapshot,
      );
      change.recreated_columns = [];
      change.recreated_widgets = [];
      change.skipped_widgets = [];
      await ctx.store.save(change);
      return runDashboardDeleteRecreation(ctx, change);
    },
  });
}

async function restoreDashboardColumnCreate(ctx, change) {
  if (
    change.creation_owned !== true ||
    change.created_column_id === undefined ||
    !change.applied_snapshot
  ) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "column_creation_not_confirmed",
      last_verification: freshVerification("column_creation_not_confirmed"),
    });
  }
  const live = await ctx.client.getDashboardColumn(
    change.dashboard_id,
    change.created_column_id,
  );
  if (live === null) {
    if (isPendingRestoreIntent(change)) {
      return ctx.finishNative(change, "restored", undefined, {
        recovered_after_uncertain_write: true,
        last_verification: freshVerification("created_column_absent"),
      });
    }
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "created_column_missing",
      last_verification: freshVerification("created_column_missing"),
    });
  }
  if (live.widgets.length > 0) {
    return ctx.finishNative(change, "conflict", undefined, {
      observed_snapshot: columnSnapshot(live),
      conflict_reason: "column_not_empty",
      last_verification: freshVerification("column_not_empty"),
    });
  }
  if (live.name !== change.applied_snapshot.name) {
    const later = await findLaterAppliedChange(
      ctx,
      { ...change, target_ref: change.created_column_ref },
      [DASHBOARD_COLUMN_UPDATE],
    );
    return ctx.finishNative(change, "conflict", undefined, {
      observed_snapshot: columnSnapshot(live),
      ...(later
        ? {
            conflict_reason: "later_owned_change",
            restore_first_change_id: later.id,
          }
        : { conflict_reason: "column_changed_since" }),
      last_verification: freshVerification(
        later ? "later_owned_change" : "column_changed_since",
      ),
    });
  }
  return deleteCreated(ctx, change, {
    send: () =>
      ctx.client.deleteDashboardColumn(
        change.dashboard_id,
        change.created_column_id,
      ),
    read: () =>
      ctx.client.getDashboardColumn(
        change.dashboard_id,
        change.created_column_id,
      ),
    absent: "created_column_absent",
    stillPresent: "created_column_still_present",
  });
}

async function restoreDashboardColumnUpdate(ctx, change) {
  if (!change.applied_snapshot) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "change_was_not_applied",
      last_verification: freshVerification("change_was_not_applied"),
    });
  }
  const live = await ctx.client.getDashboardColumn(
    change.dashboard_id,
    change.column_id,
  );
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "column_missing",
      last_verification: freshVerification("column_missing"),
    });
  }
  const pendingRestore = isPendingRestoreIntent(change);
  if (
    live.name === change.baseline_snapshot.name ||
    (pendingRestore &&
      live.name !== change.applied_snapshot.name &&
      isHubNormalizedDashboardName(change.baseline_snapshot.name, live.name))
  ) {
    return ctx.finishNative(change, "restored", undefined, {
      observed_name: live.name,
      ...(pendingRestore ? { recovered_after_uncertain_write: true } : {}),
      last_verification: freshVerification("baseline_name_observed"),
    });
  }
  if (live.name !== change.applied_snapshot.name) {
    const later = await findLaterAppliedChange(ctx, change, [
      DASHBOARD_COLUMN_UPDATE,
    ]);
    return ctx.finishNative(change, "conflict", undefined, {
      observed_name: live.name,
      ...(later
        ? {
            conflict_reason: "later_owned_change",
            restore_first_change_id: later.id,
          }
        : { conflict_reason: "column_changed_since" }),
      last_verification: freshVerification(
        later ? "later_owned_change" : "column_changed_since",
      ),
    });
  }
  return writeChange(ctx, change, "restore", {
    send: () =>
      ctx.client.updateDashboardColumn(change.dashboard_id, change.column_id, {
        name: change.baseline_snapshot.name,
      }),
    settle: (lostReply) =>
      reconcileDashboardColumnUpdate(
        ctx,
        change,
        "restore",
        lostReply !== null,
      ),
  });
}

async function runColumnDeleteRecreation(ctx, change) {
  const steps = change.recreation_widgets ?? [];
  const columnIn = (dashboard) =>
    dashboard?.columns.find(({ id }) => id === change.recreated_column_id);
  const column = {
    dashboardId: change.dashboard_id,
    id: change.recreated_column_id,
    ref: change.recreated_column_ref,
    name: change.baseline_snapshot.name,
    steps,
    missing: "recreated_column_missing",
    observe: async () => {
      const dashboard = await observedDashboard(ctx, change.dashboard_id);
      return columnIn(dashboard) ? dashboard : null;
    },
  };
  const parts = steps.map((step) => [
    step,
    recreatedWidget(ctx, change, step, column),
  ]);
  const lost = parts.find(([{ status }]) => status === "sent");
  const unsettled = lost && (await settleLostRecreation(ctx, change, ...lost));
  if (unsettled) return unsettled;
  resumeFilling(change, steps, "restore");
  return (
    (await recreateWidgets(
      ctx,
      change,
      await readWidgetTargets(ctx, steps),
      column,
    )) ??
    finishRecreation(ctx, change, parts, {
      observe: column.observe,
      missing: column.missing,
      result: "recreated_column_observed",
      snapshotOf: columnIn,
    })
  );
}

async function restoreDashboardColumnDelete(ctx, change) {
  if (change.recreated_column_id !== undefined) {
    if (change.recreation_complete === true) {
      return getDashboardColumnDelete(ctx, change);
    }
    const live = await ctx.client.getDashboard(change.dashboard_id);
    const beside = live?.columns.filter(
      ({ id }) => id !== change.recreated_column_id,
    );
    if (!live || beside.length === live.columns.length) {
      return ctx.finishNative(change, "conflict", undefined, {
        recreation_complete: false,
        conflict_reason: "recreated_column_missing",
        last_verification: freshVerification("recreated_column_missing"),
      });
    }
    // A journal of 0.9.2 does not say what the other columns held.
    change.restore_baseline_widget_ids ??= widgetsOf({ columns: beside }).map(
      ({ id }) => id,
    );
    return runColumnDeleteRecreation(ctx, change);
  }
  const settled = await settleSentUndo(ctx, change, () =>
    getDashboardColumnDelete(ctx, change),
  );
  if (settled) return settled;
  if (change.delete_confirmed !== true) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "change_was_not_applied",
      last_verification: freshVerification("change_was_not_applied"),
    });
  }
  const dashboard = await ctx.client.getDashboard(change.dashboard_id);
  if (dashboard === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  if (dashboard.columns.some(({ id }) => id === change.column_id)) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "column_still_present",
      last_verification: freshVerification("column_still_present"),
    });
  }
  change.restore_baseline_column_ids = dashboard.columns.map(({ id }) => id);
  change.restore_baseline_widget_ids = widgetsOf(dashboard).map(({ id }) => id);
  const snapshot = change.baseline_snapshot;
  return writeChange(ctx, change, "restore", {
    send: () =>
      ctx.client.createDashboardColumn({
        dashboardId: change.dashboard_id,
        ...(snapshot.name !== "" ? { name: snapshot.name } : {}),
        order: snapshot.order,
      }),
    settle: async (lostReply, created) => {
      if (lostReply !== null) {
        return recordUnknownColumnCreate(
          ctx,
          change,
          change.restore_baseline_column_ids,
          snapshot.name,
        );
      }
      change.recreated_column_id = created.id;
      change.recreated_column_ref = dashboardColumnRef(
        ctx.hubSerial,
        change.dashboard_id,
        created.id,
      );
      change.recreation_complete = false;
      change.recreation_widgets = widgetRecreationSteps(snapshot.widgets);
      change.recreated_widgets = [];
      change.skipped_widgets = [];
      await ctx.store.save(change);
      return runColumnDeleteRecreation(ctx, change);
    },
  });
}

async function restoreDashboardWidgetCreate(ctx, change) {
  if (
    change.creation_owned !== true ||
    change.created_widget_id === undefined ||
    !change.applied_snapshot
  ) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "widget_creation_not_confirmed",
      last_verification: freshVerification("widget_creation_not_confirmed"),
    });
  }
  const live = await ctx.client.getDashboardWidget(
    change.dashboard_id,
    change.created_widget_id,
  );
  if (live === null) {
    if (isPendingRestoreIntent(change)) {
      return ctx.finishNative(change, "restored", undefined, {
        recovered_after_uncertain_write: true,
        last_verification: freshVerification("created_widget_absent"),
      });
    }
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "created_widget_missing",
      last_verification: freshVerification("created_widget_missing"),
    });
  }
  const seen = await seenWidget(ctx, change, live);
  if (
    live.columnId !== change.column_id ||
    !isSeen(seen, change.applied_snapshot)
  ) {
    const later = await findLaterAppliedChange(
      ctx,
      { ...change, target_ref: change.created_widget_ref },
      [DASHBOARD_WIDGET_UPDATE, DASHBOARD_WIDGET_MOVE],
    );
    return ctx.finishNative(change, "conflict", undefined, {
      observed_snapshot: seen[0],
      ...(later
        ? {
            conflict_reason: "later_owned_change",
            restore_first_change_id: later.id,
          }
        : { conflict_reason: "widget_changed_since" }),
      last_verification: freshVerification(
        later ? "later_owned_change" : "widget_changed_since",
      ),
    });
  }
  return deleteCreated(ctx, change, {
    send: () =>
      ctx.client.deleteDashboardWidget(
        change.dashboard_id,
        change.created_widget_id,
      ),
    read: () =>
      ctx.client.getDashboardWidget(
        change.dashboard_id,
        change.created_widget_id,
      ),
    absent: "created_widget_absent",
    stillPresent: "created_widget_still_present",
  });
}

async function restoreDashboardWidgetUpdate(ctx, change) {
  if (!change.applied_snapshot) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "change_was_not_applied",
      last_verification: freshVerification("change_was_not_applied"),
    });
  }
  const live = await ctx.client.getDashboardWidget(
    change.dashboard_id,
    change.widget_id,
  );
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_missing",
      last_verification: freshVerification("widget_missing"),
    });
  }
  const seen = await seenWidget(ctx, change, live);
  const pendingRestore = isPendingRestoreIntent(change);
  if (
    isSeen(seen, change.baseline_snapshot) ||
    (pendingRestore &&
      !isSeen(seen, change.applied_snapshot) &&
      seen.some((widget) =>
        sameWidgetContent(widget, change.baseline_snapshot, {
          allowNormalizedName: true,
        }),
      ))
  ) {
    return ctx.finishNative(change, "restored", undefined, {
      observed_snapshot: seen[0],
      ...(pendingRestore ? { recovered_after_uncertain_write: true } : {}),
      last_verification: freshVerification("baseline_widget_observed"),
    });
  }
  if (!isSeen(seen, change.applied_snapshot)) {
    const later = await findLaterAppliedChange(ctx, change, [
      DASHBOARD_WIDGET_UPDATE,
    ]);
    return ctx.finishNative(change, "conflict", undefined, {
      observed_snapshot: seen[0],
      ...(later
        ? {
            conflict_reason: "later_owned_change",
            restore_first_change_id: later.id,
          }
        : { conflict_reason: "widget_changed_since" }),
      last_verification: freshVerification(
        later ? "later_owned_change" : "widget_changed_since",
      ),
    });
  }
  const missingRefs = await findMissingLiveWidgetRefs(
    ctx,
    change.home_ref,
    change.baseline_snapshot,
    { refreshCatalog: true },
  );
  if (missingRefs.length > 0) {
    return ctx.finishNative(change, "conflict", undefined, {
      missing_refs: missingRefs,
      conflict_reason: "referenced_entity_missing",
      last_verification: freshVerification("referenced_entity_missing"),
    });
  }
  return writeChange(ctx, change, "restore", {
    send: () =>
      ctx.client.updateDashboardWidget(change.dashboard_id, change.widget_id, {
        name: change.baseline_snapshot.name,
        kindKey: change.baseline_snapshot.type,
        payload: change.baseline_snapshot.payload,
      }),
    settle: (lostReply) =>
      reconcileDashboardWidgetUpdate(
        ctx,
        change,
        "restore",
        lostReply !== null,
      ),
  });
}

async function restoreDashboardWidgetDelete(ctx, change) {
  if (change.recreated_widget_id !== undefined) {
    return getDashboardWidgetDelete(ctx, change);
  }
  const settled = await settleSentUndo(ctx, change, () =>
    getDashboardWidgetDelete(ctx, change),
  );
  if (settled) return settled;
  if (change.delete_confirmed !== true) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "change_was_not_applied",
      last_verification: freshVerification("change_was_not_applied"),
    });
  }
  const dashboard = await ctx.client.getDashboard(change.dashboard_id);
  if (dashboard === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  const column = dashboard.columns.find(
    ({ id }) => id === change.baseline_snapshot.column_id,
  );
  if (!column) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "column_missing",
      last_verification: freshVerification("column_missing"),
    });
  }
  if (column.widgets.some(({ id }) => id === change.widget_id)) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_still_present",
      last_verification: freshVerification("widget_still_present"),
    });
  }
  const missingRefs = await findMissingLiveWidgetRefs(
    ctx,
    change.home_ref,
    change.baseline_snapshot,
    { refreshCatalog: true },
  );
  if (missingRefs.length > 0) {
    return ctx.finishNative(change, "conflict", undefined, {
      missing_refs: missingRefs,
      conflict_reason: "referenced_entity_missing",
      last_verification: freshVerification("referenced_entity_missing"),
    });
  }
  change.restore_baseline_widget_ids = widgetsOf(dashboard).map(({ id }) => id);
  return writeChange(ctx, change, "restore", {
    send: () =>
      ctx.client.createDashboardWidget({
        dashboardId: change.dashboard_id,
        columnId: change.baseline_snapshot.column_id,
        ...(change.baseline_snapshot.name !== ""
          ? { name: change.baseline_snapshot.name }
          : {}),
        order: change.baseline_snapshot.order,
        kindKey: change.baseline_snapshot.type,
        payload: change.baseline_snapshot.payload,
      }),
    settle: (lostReply, created) =>
      lostReply !== null
        ? recordUnknownWidgetCreate(
            ctx,
            change,
            change.restore_baseline_widget_ids,
            change.baseline_snapshot,
          )
        : finishWidgetRecreation(ctx, change, created),
  });
}

async function finishWidgetRecreation(ctx, change, created) {
  change.recreated_widget_id = created.id;
  change.recreated_widget_ref = dashboardWidgetRef(
    ctx.hubSerial,
    change.dashboard_id,
    created.id,
  );
  await ctx.store.save(change);
  const live = await ctx.client.getDashboardWidget(
    change.dashboard_id,
    created.id,
  );
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "recreated_widget_missing",
      last_verification: freshVerification("recreated_widget_missing"),
    });
  }
  return ctx.finishNative(change, "restored", undefined, {
    recreated_snapshot: widgetSnapshot(live),
    last_verification: freshVerification("recreated_widget_observed"),
  });
}

async function restoreDashboardWidgetMove(ctx, change) {
  if (!change.applied_columns) {
    return ctx.finishNative(change, "not_owned", undefined, {
      conflict_reason: "change_was_not_applied",
      last_verification: freshVerification("change_was_not_applied"),
    });
  }
  const live = await ctx.client.getDashboard(change.dashboard_id);
  if (live === null) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "dashboard_missing",
      last_verification: freshVerification("dashboard_missing"),
    });
  }
  for (const { column_id: columnId } of change.baseline_columns) {
    if (!live.columns.some(({ id }) => id === columnId)) {
      return ctx.finishNative(change, "conflict", undefined, {
        conflict_reason: "column_missing",
        last_verification: freshVerification("column_missing"),
      });
    }
  }
  const hasWidget = live.columns.some((column) =>
    column.widgets.some(({ id }) => id === change.widget_id),
  );
  if (!hasWidget) {
    return ctx.finishNative(change, "conflict", undefined, {
      conflict_reason: "widget_missing",
      last_verification: freshVerification("widget_missing"),
    });
  }
  const pendingRestore = isPendingRestoreIntent(change);
  if (!pendingRestore) {
    const later = await findLaterAppliedDashboardLayoutChange(ctx, change);
    if (later) {
      return ctx.finishNative(change, "conflict", undefined, {
        conflict_reason: "later_owned_change",
        restore_first_change_id: later.id,
        last_verification: freshVerification("later_owned_change"),
      });
    }
  }
  if (sameColumnsLayout(live, change.baseline_columns)) {
    return ctx.finishNative(change, "restored", undefined, {
      ...(pendingRestore ? { recovered_after_uncertain_write: true } : {}),
      last_verification: freshVerification("baseline_layout_observed"),
    });
  }
  if (!sameColumnsLayout(live, change.applied_columns)) {
    const later = await findLaterAppliedDashboardLayoutChange(ctx, change);
    return ctx.finishNative(change, "conflict", undefined, {
      ...(later
        ? {
            conflict_reason: "later_owned_change",
            restore_first_change_id: later.id,
          }
        : { conflict_reason: "dashboard_layout_changed_since" }),
      last_verification: freshVerification(
        later ? "later_owned_change" : "dashboard_layout_changed_since",
      ),
    });
  }
  const restoreOrders = change.baseline_columns.flatMap(
    ({ column_id, widgets }) =>
      widgets.map(({ id, order }) => ({
        dashboardId: change.dashboard_id,
        columnId: column_id,
        id,
        order,
      })),
  );
  return writeChange(ctx, change, "restore", {
    send: () => ctx.client.reorderDashboardWidgets(restoreOrders),
    settle: (lostReply) =>
      reconcileDashboardWidgetMove(ctx, change, "restore", lostReply !== null),
  });
}

// ---- Presentation, History & Summary Helpers -------------------------------

function widgetDiffView(homeRef, widget) {
  if (!widget) return null;
  const base = {
    name: widget.name ?? "",
    type: widget.type,
  };
  if (widget.type === "characteristic" || widget.type === "chart") {
    return {
      ...base,
      item_refs: (widget.payload?.items ?? []).map(
        ({ aId, sId, cId }) =>
          `${homeRef}/accessory/${aId}/service/${sId}/characteristic/${cId}`,
      ),
      ...(widget.type === "chart" && widget.payload?.group !== undefined
        ? { history_group: widget.payload.group }
        : {}),
    };
  }
  if (widget.type === "service" || widget.type === "camera") {
    return {
      ...base,
      item_refs: (widget.payload?.items ?? []).map(
        ({ aId, sId }) => `${homeRef}/accessory/${aId}/service/${sId}`,
      ),
      ...(widget.type === "service" &&
      typeof widget.payload?.showRooms === "boolean"
        ? { show_rooms: widget.payload.showRooms }
        : {}),
    };
  }
  if (widget.type === "shortcut") {
    return {
      ...base,
      shortcut_ids: (widget.payload?.items ?? []).map(({ id }) => id),
    };
  }
  return base;
}

// What an undone deletion could not put back, for the owner to hear of.
function notBackMessage(change) {
  if (change.status !== "restored") return {};
  const parts = [
    change.skipped_widgets?.length > 0 &&
      "Not everything came back: what the widgets in skipped_widgets show or lead to was not on the hub. Tell the owner; once it is there, add them with dashboard_widget_create.",
    skippedShortcuts(change).length > 0 &&
      "The dashboard is back, but the shortcuts to it in skipped_shortcuts, on other dashboards, are not: each was changed (changed_since) or removed (widget_missing) after the deletion, or the hub refused it (hub_refused). Nothing of the owner's was written over. Tell the owner which; add one with dashboard_widget_update if they want it.",
    change.shortcuts_unknown === true &&
      "The dashboard is back, but shortcuts to it on other dashboards may not be: this deletion was saved before they were remembered. Tell the owner; look at the shortcut widgets of the other dashboards.",
  ].filter(Boolean);
  return parts.length > 0 ? { message: parts.join(" ") } : {};
}

function skippedShortcuts(change) {
  return (change.removed_shortcuts ?? [])
    .filter(({ reason }) => reason !== undefined)
    .map((shortcut) => ({
      dashboard_name: redactSensitiveText(shortcut.dashboard_name ?? ""),
      widget_name: redactSensitiveText(shortcut.name),
      widget_ref: `${change.home_ref}/dashboard/${shortcut.dashboard_id}/widget/${shortcut.id}`,
      reason: shortcut.reason,
      ...(shortcut.reason === HUB_REFUSED
        ? { shortcut_ids: shortcutIds(shortcut) }
        : {}),
    }));
}

// The dashboard or column of this change is there and still misses parts.
function isPartlyFilled(change) {
  return (
    (change.created_dashboard_id !== undefined &&
      change.creation_complete === false) ||
    ((change.recreated_dashboard_id ?? change.recreated_column_id) !==
      undefined &&
      change.recreation_complete === false)
  );
}

export function publicDashboardChange(change, options = {}) {
  const verification = Object.hasOwn(options, "verification")
    ? options.verification
    : change.last_verification;
  const common = {
    status: change.status,
    change_ref: `spruthub-change://native/${change.id}`,
    operation: change.kind,
    reason: change.reason,
    target_ref: change.target_ref,
  };
  const warnings = Array.isArray(change.warnings)
    ? [...change.warnings]
    : typeof change.warning === "string" && change.warning.length > 0
      ? [change.warning]
      : [];
  const tail = {
    native_write_sent: change.native_write_sent,
    native_acknowledged: change.native_acknowledged,
    ...(change.write_intent
      ? { write_intent: structuredClone(change.write_intent) }
      : {}),
    ...(verification ? { verification } : {}),
    ...publicCandidates(change),
    ...(change.conflict_reason === PART_TWICE
      ? {
          message:
            "A create of this undo that was sent again arrived twice, the first one late: the candidates are beside what the undo put back. Delete the extra one, then restore this change again.",
          next: inspectEntityNext(candidatesOf(change)[0]?.ref),
        }
      : unsettledWriteNext(change, verification, {
          goesOn: isPartlyFilled(change),
        })),
    ...notBackMessage(change),
    ...(change.recovered_after_uncertain_write
      ? { recovered_after_uncertain_write: true }
      : {}),
    ...(change.conflict_reason
      ? { conflict_reason: change.conflict_reason }
      : {}),
    ...(change.conflict_reason === "later_owned_change" &&
    typeof change.restore_first_change_id === "string"
      ? {
          restore_first_change_ref: `spruthub-change://native/${change.restore_first_change_id}`,
        }
      : {}),
    ...(change.missing_refs ? { missing_refs: [...change.missing_refs] } : {}),
    ...(change.history_app_missing === true
      ? { history_app_missing: true }
      : {}),
    ...(warnings.length > 0
      ? {
          warning:
            typeof change.warning === "string" && change.warning.length > 0
              ? change.warning
              : warnings.join(" "),
          warnings,
        }
      : {}),
    ...(change.hub_normalized_name
      ? {
          hub_normalized_name: structuredClone(change.hub_normalized_name),
          name_normalized: true,
        }
      : {}),
  };

  if (change.kind === DASHBOARD_CREATE) {
    return {
      ...common,
      diff: {
        dashboard: {
          from: null,
          to: {
            name: change.requested_name,
            columns: [...(change.requested_column_names ?? [])],
          },
        },
      },
      ...(change.created_dashboard_ref
        ? {
            created_dashboard_ref: change.created_dashboard_ref,
            created_columns: (change.created_columns ?? []).map((col) => ({
              ...col,
            })),
            creation_complete: change.creation_complete === true,
          }
        : {}),
      creation_owned: change.creation_owned === true,
      ...tail,
      restore_supported: change.creation_owned === true,
      limitations: [
        "SprutHub creates dashboards with 0 columns; dashboard_create creates the requested columns sequentially.",
        "Restore deletes the dashboard only while its name and empty created columns are unchanged.",
      ],
    };
  }

  if (change.kind === DASHBOARD_UPDATE) {
    return {
      ...common,
      diff: {
        name: {
          from: change.baseline_snapshot.name,
          to: change.requested_name,
        },
      },
      ...(options.observedName !== undefined
        ? { observed_name: options.observedName }
        : change.observed_name !== undefined
          ? { observed_name: change.observed_name }
          : {}),
      ...tail,
      restore_supported: true,
      limitations: [
        "SprutHub exposes no native compare-and-set; restore checks live name before writing.",
      ],
    };
  }

  if (change.kind === DASHBOARD_DELETE) {
    return {
      ...common,
      dashboard: {
        ref: change.target_ref,
        name: change.baseline_snapshot.name,
        column_count: change.column_count,
        widget_count: change.widget_count,
      },
      ...(change.recreated_dashboard_ref
        ? {
            recreated_dashboard_ref: change.recreated_dashboard_ref,
            recreation_complete: change.recreation_complete === true,
            recreated_columns: structuredClone(change.recreated_columns ?? []),
            recreated_widgets: structuredClone(change.recreated_widgets ?? []),
            skipped_widgets: structuredClone(change.skipped_widgets ?? []),
          }
        : {}),
      ...(skippedShortcuts(change).length > 0
        ? { skipped_shortcuts: skippedShortcuts(change) }
        : {}),
      ...(change.shortcuts_unknown === true ? { shortcuts_unknown: true } : {}),
      ...tail,
      restore_supported:
        ["prepared", "applying", "uncertain", "applied"].includes(
          change.status,
        ) ||
        (change.status === "conflict" &&
          change.recreated_dashboard_id !== undefined &&
          change.recreation_complete !== true),
      limitations: [
        "Deleting a dashboard cascades all columns and widgets; undo recreates them under a new dashboard ID and skips widgets whose referenced devices or shortcut dashboards no longer exist.",
        "The hub also takes the dashboard out of the shortcut widgets of other dashboards; undo puts it back only into those not changed since and names the rest in skipped_shortcuts.",
      ],
    };
  }

  if (change.kind === DASHBOARD_COLUMN_CREATE) {
    return {
      ...common,
      dashboard_ref: change.target_ref,
      diff: {
        column: { from: null, to: { name: change.requested_name } },
      },
      ...(change.created_column_ref
        ? { created_column_ref: change.created_column_ref }
        : {}),
      creation_owned: change.creation_owned === true,
      ...tail,
      restore_supported: change.creation_owned === true,
      limitations: [
        "Restore deletes the created column only while its name is unchanged and it has 0 widgets.",
      ],
    };
  }

  if (change.kind === DASHBOARD_COLUMN_UPDATE) {
    return {
      ...common,
      dashboard_ref: `${change.home_ref}/dashboard/${change.dashboard_id}`,
      diff: {
        name: {
          from: change.baseline_snapshot.name,
          to: change.requested_name,
        },
      },
      ...(options.observedName !== undefined
        ? { observed_name: options.observedName }
        : change.observed_name !== undefined
          ? { observed_name: change.observed_name }
          : {}),
      ...tail,
      restore_supported: true,
      limitations: [
        "SprutHub exposes no native compare-and-set; restore checks live column name before writing.",
      ],
    };
  }

  if (change.kind === DASHBOARD_COLUMN_DELETE) {
    return {
      ...common,
      dashboard_ref: `${change.home_ref}/dashboard/${change.dashboard_id}`,
      column: {
        ref: change.target_ref,
        name: change.baseline_snapshot.name,
        widget_count: change.widget_count,
      },
      ...(change.recreated_column_ref
        ? {
            recreated_column_ref: change.recreated_column_ref,
            recreation_complete: change.recreation_complete === true,
            recreated_widgets: structuredClone(change.recreated_widgets ?? []),
            skipped_widgets: structuredClone(change.skipped_widgets ?? []),
          }
        : {}),
      ...tail,
      restore_supported:
        ["prepared", "applying", "uncertain", "applied"].includes(
          change.status,
        ) ||
        (change.status === "conflict" &&
          change.recreated_column_id !== undefined &&
          change.recreation_complete !== true),
      limitations: [
        "Deleting a column cascades all widgets inside it; undo recreates the column and widgets while the dashboard still exists, skipping widgets whose referenced devices or shortcut dashboards no longer exist.",
      ],
    };
  }

  if (change.kind === DASHBOARD_WIDGET_CREATE) {
    return {
      ...common,
      dashboard_ref: `${change.home_ref}/dashboard/${change.dashboard_id}`,
      column_ref: change.target_ref,
      diff: {
        widget: {
          from: null,
          to: widgetDiffView(change.home_ref, change.requested_widget),
        },
      },
      ...(change.created_widget_ref
        ? { created_widget_ref: change.created_widget_ref }
        : {}),
      creation_owned: change.creation_owned === true,
      ...tail,
      restore_supported: change.creation_owned === true,
      limitations: [
        "Restore deletes the created widget only while its live payload still matches the applied snapshot.",
      ],
    };
  }

  if (change.kind === DASHBOARD_WIDGET_UPDATE) {
    return {
      ...common,
      dashboard_ref: `${change.home_ref}/dashboard/${change.dashboard_id}`,
      column_ref: `${change.home_ref}/dashboard/${change.dashboard_id}/column/${change.column_id}`,
      diff: {
        widget: {
          from: widgetDiffView(change.home_ref, change.baseline_snapshot),
          to: widgetDiffView(change.home_ref, change.requested_widget),
        },
      },
      ...tail,
      restore_supported: true,
      limitations: [
        "Restore writes the previous widget payload back only while live state still matches the applied snapshot and referenced devices or shortcut dashboards still exist.",
      ],
    };
  }

  if (change.kind === DASHBOARD_WIDGET_MOVE) {
    return {
      ...common,
      dashboard_ref: `${change.home_ref}/dashboard/${change.dashboard_id}`,
      source_column_ref: change.source_column_ref,
      column_ref: change.column_ref,
      diff: {
        from: {
          column_ref: change.source_column_ref,
          column_name: redactSensitiveText(change.source_column_name ?? ""),
          position: change.source_position,
        },
        to: {
          column_ref: change.column_ref,
          column_name: redactSensitiveText(change.dest_column_name ?? ""),
          position: change.target_position,
        },
      },
      ...tail,
      restore_supported: true,
      limitations: [
        "Reorders all widgets in every affected column contiguously (0..N-1) in one dashboardWidget.orders RPC.",
        "Restore puts back the original column membership and orders only while affected columns still match the applied layout.",
      ],
    };
  }

  // DASHBOARD_WIDGET_DELETE
  return {
    ...common,
    dashboard_ref: `${change.home_ref}/dashboard/${change.dashboard_id}`,
    column_ref: `${change.home_ref}/dashboard/${change.dashboard_id}/column/${change.column_id}`,
    widget: widgetDiffView(change.home_ref, change.baseline_snapshot),
    ...(change.recreated_widget_ref
      ? { recreated_widget_ref: change.recreated_widget_ref }
      : {}),
    ...tail,
    restore_supported: [
      "prepared",
      "applying",
      "uncertain",
      "applied",
    ].includes(change.status),
    limitations: [
      "Undo recreates the widget in the same column under a new widget ID if dashboard, column and referenced devices or shortcut dashboards still exist.",
    ],
  };
}

export function dashboardChangeName(change) {
  switch (change.kind) {
    case DASHBOARD_CREATE:
      return (
        change.applied_snapshot?.name ??
        change.applied_dashboard_name ??
        change.requested_name
      );
    case DASHBOARD_UPDATE:
      return change.baseline_snapshot?.name;
    case DASHBOARD_DELETE:
      return change.baseline_snapshot?.name;
    case DASHBOARD_COLUMN_CREATE:
      return (
        change.applied_snapshot?.name ||
        change.requested_name ||
        change.dashboard_name
      );
    case DASHBOARD_COLUMN_UPDATE:
      return change.baseline_snapshot?.name || change.requested_name;
    case DASHBOARD_COLUMN_DELETE:
      return change.baseline_snapshot?.name;
    case DASHBOARD_WIDGET_CREATE:
      return (
        change.applied_snapshot?.name ||
        change.requested_widget?.name ||
        change.requested_widget?.type
      );
    case DASHBOARD_WIDGET_UPDATE:
      return (
        change.applied_snapshot?.name ||
        change.requested_widget?.name ||
        change.baseline_snapshot?.name ||
        change.baseline_snapshot?.type
      );
    case DASHBOARD_WIDGET_DELETE:
      return change.baseline_snapshot?.name || change.baseline_snapshot?.type;
    case DASHBOARD_WIDGET_MOVE:
      return (
        (change.widget_name
          ? redactSensitiveText(change.widget_name)
          : undefined) || change.widget_type
      );
    default:
      return undefined;
  }
}

export function dashboardSummaryValue(change) {
  if (
    (change.kind === DASHBOARD_UPDATE ||
      change.kind === DASHBOARD_COLUMN_UPDATE) &&
    change.baseline_snapshot &&
    typeof change.requested_name === "string"
  ) {
    return {
      from: change.baseline_snapshot.name,
      to: change.applied_snapshot?.name ?? change.requested_name,
    };
  }
  if (change.kind === DASHBOARD_WIDGET_MOVE) {
    const fromCol = redactSensitiveText(
      change.source_column_name || `#${change.source_column_id}`,
    );
    const toCol = redactSensitiveText(
      change.dest_column_name || `#${change.column_id}`,
    );
    return {
      from: `${fromCol}[${change.source_position}]`,
      to: `${toCol}[${change.target_position}]`,
    };
  }
  return undefined;
}

export function dashboardRestoreSupported(
  change,
  { activeStatus, isConflict },
) {
  if (change.native_write_sent !== true) return false;
  if (
    change.kind === DASHBOARD_CREATE ||
    change.kind === DASHBOARD_COLUMN_CREATE ||
    change.kind === DASHBOARD_WIDGET_CREATE
  ) {
    return change.creation_owned === true;
  }
  if (
    change.kind === DASHBOARD_UPDATE ||
    change.kind === DASHBOARD_COLUMN_UPDATE ||
    change.kind === DASHBOARD_WIDGET_UPDATE ||
    change.kind === DASHBOARD_WIDGET_MOVE
  ) {
    return isConflict
      ? (change.applied_snapshot !== undefined ||
          change.applied_columns !== undefined) &&
          change.conflict_reason === "later_owned_change"
      : activeStatus;
  }
  if (
    change.kind === DASHBOARD_DELETE ||
    change.kind === DASHBOARD_COLUMN_DELETE
  ) {
    if (isConflict) {
      return (
        change.conflict_reason === "partial_recreation_refused" &&
        change.recreation_complete !== true
      );
    }
    return activeStatus;
  }
  return activeStatus;
}

export function dashboardAffectedRefs(change, homeRef, canonicalAncestors) {
  const refs = [change.target_ref, ...canonicalAncestors(change.target_ref)];
  if (change.dashboard_id !== undefined) {
    refs.push(`${homeRef}/dashboard/${change.dashboard_id}`);
  }
  if (change.dashboard_id !== undefined && change.column_id !== undefined) {
    refs.push(
      `${homeRef}/dashboard/${change.dashboard_id}/column/${change.column_id}`,
    );
  }
  if (
    change.dashboard_id !== undefined &&
    change.source_column_id !== undefined
  ) {
    refs.push(
      `${homeRef}/dashboard/${change.dashboard_id}/column/${change.source_column_id}`,
    );
  }
  for (const ref of [
    change.source_column_ref,
    change.column_ref,
    change.created_dashboard_ref,
    change.recreated_dashboard_ref,
    change.created_column_ref,
    change.recreated_column_ref,
    change.created_widget_ref,
    change.recreated_widget_ref,
  ]) {
    if (typeof ref === "string") {
      refs.push(ref, ...canonicalAncestors(ref));
    }
  }
  for (const list of [
    change.created_columns,
    change.recreated_columns,
    change.recreated_widgets,
    candidatesOf(change),
  ]) {
    for (const item of list ?? []) {
      if (typeof item?.ref === "string") {
        refs.push(item.ref, ...canonicalAncestors(item.ref));
      }
    }
  }
  if (change.kind === DASHBOARD_DELETE && change.baseline_snapshot) {
    const dashId = change.baseline_snapshot.id;
    for (const column of change.baseline_snapshot.columns ?? []) {
      refs.push(`${homeRef}/dashboard/${dashId}/column/${column.id}`);
      for (const widget of column.widgets ?? []) {
        refs.push(`${homeRef}/dashboard/${dashId}/widget/${widget.id}`);
      }
    }
  } else if (
    change.kind === DASHBOARD_COLUMN_DELETE &&
    change.baseline_snapshot
  ) {
    for (const widget of change.baseline_snapshot.widgets ?? []) {
      refs.push(
        `${homeRef}/dashboard/${change.dashboard_id}/widget/${widget.id}`,
      );
    }
  }
  // Include referenced device/service/characteristic items for widget ops.
  const serial = decodeURIComponent(homeRef.slice("spruthub://hub/".length));
  for (const widget of [change.baseline_snapshot, change.requested_widget]) {
    if (!widget?.payload?.items) continue;
    if (widget.type === "characteristic" || widget.type === "chart") {
      for (const { aId, sId, cId } of widget.payload.items) {
        const ref = characteristicRef(serial, aId, sId, cId);
        refs.push(ref, ...canonicalAncestors(ref));
      }
    } else if (widget.type === "service" || widget.type === "camera") {
      for (const { aId, sId } of widget.payload.items) {
        const ref = serviceRef(serial, aId, sId);
        refs.push(ref, ...canonicalAncestors(ref));
      }
    }
  }
  return refs;
}

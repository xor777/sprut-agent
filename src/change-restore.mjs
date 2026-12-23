import { catalogChangeName, isCatalogChangeKind } from "./catalog-changes.mjs";
import { valuesEqual } from "./change-contracts.mjs";
import { nativeChangeNext } from "./change-refs.mjs";
import { compareApplication, publicCandidates } from "./change-write.mjs";
import {
  dashboardChangeName,
  dashboardSummaryValue,
  isDashboardChangeKind,
} from "./dashboard-changes.mjs";
import { resendDeviceCommandsNext } from "./device-commands.mjs";
import {
  changeOperation,
  LIGHT_GROUP_MEMBERS,
} from "./light-group-members.mjs";
import { isNativeValueChange } from "./native-values.mjs";
import { isRoomChangeKind, roomChangeName } from "./room-changes.mjs";
import {
  isRoomServiceOrderKind,
  roomServiceOrderChangeName,
  roomServiceOrderSummaryValue,
} from "./room-service-order.mjs";
import { SprutHubError } from "./spruthub-client.mjs";
import { WINDOW_BUTTON } from "./window-buttons.mjs";

// Newest first, so a later change of a target is undone before the one it
// built on. Of device commands in a row the levels of lamps go last: only a
// lamp that is on once its on/off is back gets its level.
export function undoOrder(changes) {
  const ordered = [];
  const levels = [];
  for (const change of changes.toSorted((left, right) =>
    compareApplication(right, left),
  )) {
    if (change.lamp_level === true) {
      levels.push(change);
      continue;
    }
    if (change.kind !== "characteristic_value") {
      ordered.push(...levels.splice(0));
    }
    ordered.push(change);
  }
  return [...ordered, ...levels];
}

export function restoreIntentTime(change) {
  return change.write_intent?.direction === "restore" &&
    change.write_intent?.rejection === undefined
    ? change.write_intent.at
    : undefined;
}

export function restoreItemBase(change) {
  const name = changeName(change);
  const value = isNativeValueChange(change) ? summaryValue(change) : undefined;
  return {
    change_ref: `spruthub-change://native/${change.id}`,
    operation: changeOperation(change),
    ...(name ? { name } : {}),
    ...(typeof change.target_ref === "string"
      ? { target_ref: change.target_ref }
      : {}),
    ...(change.bridge_export ? { bridge: change.bridge_export.bridge } : {}),
    ...(change.kind === "characteristic_value" && change.contract?.type
      ? { type: change.contract.type }
      : {}),
    // From what the agent set back to what it was.
    ...(value ? { value: { from: value.to, to: value.from } } : {}),
  };
}

export function restoreItem(change, result, before) {
  const base = restoreItemBase(change);
  const observed =
    result.observed_value !== undefined &&
    result.observed_value !== null &&
    Object.hasOwn(result.observed_value, "value")
      ? { observed_value: result.observed_value.value }
      : {};
  if (result.restore_outcome) {
    const { status, ...outcome } = result.restore_outcome;
    return {
      ...base,
      status,
      sent: false,
      ...outcome,
      ...observed,
      ...(result.next ? { next: result.next } : {}),
    };
  }
  const intentAt = restoreIntentTime(change);
  const sent = intentAt !== undefined && intentAt !== before.restoreIntentAt;
  // Settled or still unknown underneath, a change the agent changed again
  // later is undone after that one.
  if (result.conflict_reason === "later_owned_change") {
    return {
      ...base,
      status: "skipped",
      reason: "later_change",
      sent,
      later_change_ref: result.restore_first_change_ref,
      ...observed,
    };
  }
  switch (result.status) {
    case "restored":
      if (before.status === "restored" && !sent) {
        return {
          ...base,
          status: "restored",
          sent: false,
          note: "already_restored",
          ...told(result),
        };
      }
      if (intentAt !== undefined) {
        return {
          ...base,
          status: "restored",
          sent,
          ...observed,
          ...told(result),
        };
      }
      if (
        change.lamp_level ||
        (isNativeValueChange(change) &&
          valuesEqual(change.baseline_value, change.requested_value))
      ) {
        // Another command of the call may have put the lamp back already.
        return {
          ...base,
          status: "restored",
          sent: false,
          ...(result.levels_left ? {} : { note: "nothing_to_restore" }),
          ...observed,
          ...told(result),
        };
      }
      // Back as it was without this restore: someone else undid it.
      return {
        ...base,
        status: "skipped",
        reason: "changed_since",
        sent: false,
        already_previous: true,
        ...observed,
      };
    case "conflict":
      if (
        ["manual_change", "value_changed_after_apply"].includes(
          result.conflict_reason,
        )
      ) {
        return {
          ...base,
          status: "skipped",
          reason: "changed_since",
          sent: false,
          already_previous: false,
          ...observed,
        };
      }
      return {
        ...base,
        status: "skipped",
        reason: result.conflict_reason ?? "conflict",
        sent: false,
        ...(result.message
          ? { message: result.message, next: result.next }
          : {}),
        ...(result.room_contents
          ? { room_contents: result.room_contents }
          : {}),
        ...(result.referencing_scenario_targets
          ? {
              referencing_scenario_targets: result.referencing_scenario_targets,
            }
          : {}),
        ...(result.logic_assignments
          ? { logic_assignments: result.logic_assignments }
          : {}),
        ...observed,
      };
    case "not_owned":
      return {
        ...base,
        status: "skipped",
        reason: [
          "change_was_not_applied",
          "room_creation_not_confirmed",
        ].includes(result.conflict_reason)
          ? "not_applied"
          : "not_owned",
        sent: false,
        ...observed,
      };
    case "uncertain":
    case "applying":
    case "restoring": {
      const restoring = restoreIntentTime(change) !== undefined;
      return {
        ...base,
        status: "uncertain",
        reason: restoring ? "restore_unconfirmed" : "apply_unconfirmed",
        sent,
        ...observed,
        ...publicCandidates(change),
        ...told(result),
        next:
          (restoring && restoreResendNext(change, result)) ||
          result.next ||
          nativeChangeNext(base.change_ref),
      };
    }
    case "applied":
      // An interrupted apply confirmed only now; the restore itself is
      // the next call.
      return {
        ...base,
        status: "skipped",
        reason: "apply_confirmed_now",
        sent: false,
        ...observed,
        next: {
          tool: "restore_native_change",
          arguments: { change_ref: base.change_ref },
        },
      };
    default:
      return {
        ...base,
        status: "skipped",
        reason: result.status,
        sent: false,
        ...observed,
      };
  }
}

// A device command's undo write with no confirmation while the device still
// shows the agent's value: undo does not resend a command by itself (the
// first write may still be on its way), so the item offers the explicit
// resend of the previous value, as a held send_device_commands item does. Not
// for lamps: undoing again reads them and writes only what is still needed.
export function restoreResendNext(change, result) {
  if (
    change.kind !== "characteristic_value" ||
    change.lamps ||
    change.lamp_level ||
    !result.observed_value ||
    !valuesEqual(result.observed_value, change.requested_value)
  ) {
    return undefined;
  }
  return resendDeviceCommandsNext(
    change.home_ref,
    [{ target_ref: change.target_ref, value: change.baseline_value.value }],
    `Undo: ${change.reason}`,
  );
}

export function restoreFailureItem(change, error) {
  const base = restoreItemBase(change);
  if (error instanceof SprutHubError && error.code === "restore_unsupported") {
    return {
      ...base,
      status: "skipped",
      reason: "not_restorable",
      sent: false,
      message: error.message,
    };
  }
  const details = error instanceof SprutHubError ? (error.details ?? {}) : {};
  return {
    ...base,
    status: "failed",
    sent: details.rejection !== undefined || details.hub_effect === "partial",
    error: {
      code: error instanceof SprutHubError ? error.code : "internal_error",
      message:
        error instanceof SprutHubError
          ? error.message
          : "The restore failed inside sprut-agent.",
      ...(error instanceof SprutHubError && error.action
        ? { action: error.action }
        : {}),
    },
    ...(details.hub_effect ? { hub_effect: details.hub_effect } : {}),
    ...(details.rejection ? { rejection: details.rejection } : {}),
    next: details.next ?? nativeChangeNext(base.change_ref),
  };
}

export function restoreChangesResult(homeRef, results) {
  const summary = {
    total: results.length,
    restored: 0,
    skipped: 0,
    failed: 0,
    uncertain: 0,
  };
  for (const { status } of results) summary[status] += 1;
  return {
    status:
      summary.restored === summary.total &&
      !results.some(
        (result) =>
          result.levels_left ||
          result.lamps_kept ||
          result.devices_left ||
          result.skipped_widgets ||
          result.skipped_shortcuts ||
          result.settings_not_restored,
      )
        ? "ok"
        : "incomplete",
    home_ref: homeRef,
    summary,
    results,
    limitations: [
      "Results are in the order the changes were undone: newest first, a lamp's on/off before its level. Each item was checked against the home right before its own write.",
      "skipped changed_since: the value or configuration changed after the agent's change (by hand, in the app or by a scenario) and was left as it is; already_previous=true means it is already as before. later_change: undo later_change_ref first, or together. device_unavailable: the device is offline; try again when it is back. lamp_level_not_restored: the lamp is off, and a brightness or color written to it would switch it on, so it keeps the one the agent set. levels_left: the same for lamps of a change otherwise undone. Tell the owner; undone again once the lamp is on, it is put back. lamps_kept: lamps the undo leaves as they are, changed_since or, as their light before the command could not be read, former_value_unknown; tell the owner which.",
      "A device command is put back as a value; what happened meanwhile (light, movement, a scenario it triggered) is not undone. Scenario runs, window button presses, sent notifications and HTTP requests cannot be undone.",
    ],
  };
}

// The name the owner knows the target by, as saved with the change: the
// device and channel of a command, the room, the scenario.
export function changeName(change) {
  if (typeof change.target_name === "string" && change.target_name !== "") {
    return change.target_name;
  }
  switch (change.kind) {
    case "accessory_placement":
      return change.baseline_snapshot?.name;
    case "room_create":
      return change.applied_snapshot?.name ?? change.requested_name;
    case "room_name":
    case "service_name":
      return change.baseline_value?.value;
    case "virtual_light_group":
      return change.created_accessory_snapshot?.name ?? change.requested_name;
    case "virtual_device":
      return change.created_snapshot?.name ?? change.requested_name;
    case LIGHT_GROUP_MEMBERS:
      return change.group?.name;
    case "block_create":
    case "logic_source_create":
      return change.requested_snapshot?.name;
    case "block_data_update":
    case "block_action_pause":
    case "scenario_run":
    case "scenario_delete":
    case "logic_source_update":
      return change.baseline_snapshot?.name;
    case WINDOW_BUTTON:
      return change.button_name ?? change.option_key;
    default:
      return isDashboardChangeKind(change.kind)
        ? dashboardChangeName(change)
        : isRoomServiceOrderKind(change.kind)
          ? roomServiceOrderChangeName(change)
          : isCatalogChangeKind(change.kind)
            ? catalogChangeName(change)
            : isRoomChangeKind(change.kind)
              ? roomChangeName(change)
              : undefined;
  }
}

// Settings whose values are short and safe to show in a history line, and
// a bridge export (true or false); options (which may hold codes) and long
// texts are read with get_native_change.
export const SUMMARY_VALUE_KINDS = new Set([
  "characteristic_value",
  "characteristic_notify",
  "logic_active",
  "scenario_active",
  "service_visible",
  "room_visible",
  "service_grid",
  "room_name",
  "service_name",
]);

export function summaryValue(change) {
  if (isDashboardChangeKind(change.kind)) {
    return dashboardSummaryValue(change);
  }
  if (isRoomServiceOrderKind(change.kind)) {
    return roomServiceOrderSummaryValue(change);
  }
  if (
    !(SUMMARY_VALUE_KINDS.has(change.kind) || change.bridge_export) ||
    !change.baseline_value ||
    !change.requested_value
  ) {
    return undefined;
  }
  return {
    from: change.baseline_value.value,
    to: change.requested_value.value,
  };
}

// What an undo says beyond its status: an item of a group undo keeps it as
// the undo of that change alone gives it.
const TOLD_FIELDS = new Set([
  "recreated",
  "recreated_device",
  "recreated_dashboard_ref",
  "recreated_column_ref",
  "recreated_widget_ref",
  "restored_catalog_ref",
  "recreated_room",
  "devices_left",
  "not_restored",
  "settings_not_restored",
  "levels_left",
  "lamps_kept",
  "skipped_widgets",
  "skipped_shortcuts",
  "dashboard_widgets",
  "dashboard_widgets_unread",
  "running_delay",
  "lamp_group",
  "warning",
  "warnings",
  "message",
  "next",
]);

function told(result) {
  return Object.fromEntries(
    Object.entries(result).filter(
      ([field, value]) => TOLD_FIELDS.has(field) && value?.length !== 0,
    ),
  );
}

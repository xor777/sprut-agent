import { catalogChangeName, isCatalogChangeKind } from "./catalog-changes.mjs";
import { valuesEqual } from "./change-contracts.mjs";
import { nativeChangeNext } from "./change-refs.mjs";
import { publicCandidates } from "./change-write.mjs";
import {
  dashboardChangeName,
  dashboardSummaryValue,
  isDashboardChangeKind,
} from "./dashboard-changes.mjs";
import { resendDeviceCommandNext } from "./device-commands.mjs";
import {
  changeOperation,
  LIGHT_GROUP_MEMBERS,
} from "./light-group-members.mjs";
import { isNativeValueChange } from "./native-values.mjs";
import {
  isRoomServiceOrderKind,
  roomServiceOrderChangeName,
  roomServiceOrderSummaryValue,
} from "./room-service-order.mjs";
import { SprutHubError } from "./spruthub-client.mjs";
import { WINDOW_BUTTON } from "./window-buttons.mjs";

export function restoreIntentTime(change) {
  return change.write_intent?.direction === "restore" &&
    change.write_intent?.rejection === undefined
    ? change.write_intent.at
    : undefined;
}

// A lamp switched directly for its group (group_change_id) goes right after
// the group: undone before it, the lamp would change what the group shows,
// which would read as a change by hand.
export function groupsBeforeTheirLamps(changes) {
  const ids = new Set(changes.map(({ id }) => id));
  const followsGroup = ({ group_change_id: id }) => ids.has(id);
  return changes
    .filter((change) => !followsGroup(change))
    .flatMap((change) => [
      change,
      ...changes.filter(({ group_change_id: id }) => id === change.id),
    ]);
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
      if (before.status === "restored") {
        return {
          ...base,
          status: "restored",
          sent: false,
          note: "already_restored",
          ...notBack(result),
        };
      }
      if (intentAt !== undefined) {
        return {
          ...base,
          status: "restored",
          sent,
          ...observed,
          ...recreatedScenario(result),
          ...recreatedDashboard(result),
          ...recreatedCatalog(result),
        };
      }
      if (
        isNativeValueChange(change) &&
        valuesEqual(change.baseline_value, change.requested_value)
      ) {
        return {
          ...base,
          status: "restored",
          sent: false,
          note: "nothing_to_restore",
          ...observed,
        };
      }
      // Its group's own undo, right before, put the lamp back.
      if (change.group_change_id !== undefined) {
        return { ...base, status: "restored", sent: false, ...observed };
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
        ...(result.message ? { message: result.message } : {}),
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
// resend of the previous value, as a held send_device_commands item does.
export function restoreResendNext(change, result) {
  if (
    change.kind !== "characteristic_value" ||
    !result.observed_value ||
    !valuesEqual(result.observed_value, change.requested_value)
  ) {
    return undefined;
  }
  return resendDeviceCommandNext(
    change.home_ref,
    { target_ref: change.target_ref, value: change.baseline_value.value },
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
        (result) => result.skipped_widgets || result.skipped_shortcuts,
      )
        ? "ok"
        : "incomplete",
    home_ref: homeRef,
    summary,
    results,
    limitations: [
      "Results are in the order the changes were undone: newest first. Each item was checked against the home right before its own write.",
      "skipped changed_since: the value or configuration changed after the agent's change (by hand, in the app or by a scenario) and was left as it is; already_previous=true means it is already as before. later_change: undo later_change_ref first, or together. device_unavailable: the device is offline; try again when it is back. lamp_level_not_restored: undo puts back only a lamp's on/off, never its brightness, hue, saturation or color temperature, as on the hub's lamps a brightness write switches an off lamp on; a lamp is any service with On and such a level.",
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

// A deleted scenario comes back under a new number: the item names it and
// what did not come back with it.
function recreatedScenario(result) {
  return {
    ...(result.recreated ? { recreated: result.recreated } : {}),
    ...(result.not_restored ? { not_restored: result.not_restored } : {}),
  };
}

function recreatedDashboard(result) {
  return {
    ...(result.recreated_dashboard_ref
      ? { recreated_dashboard_ref: result.recreated_dashboard_ref }
      : {}),
    ...(result.recreated_column_ref
      ? { recreated_column_ref: result.recreated_column_ref }
      : {}),
    ...(result.recreated_widget_ref
      ? { recreated_widget_ref: result.recreated_widget_ref }
      : {}),
    ...notBack(result),
  };
}

// The parts of a deleted dashboard, and the shortcuts to it, that an undo did
// not put back.
function notBack({
  skipped_widgets: widgets,
  skipped_shortcuts: shortcuts,
  message,
}) {
  return {
    ...(widgets?.length > 0 ? { skipped_widgets: widgets } : {}),
    ...(shortcuts ? { skipped_shortcuts: shortcuts } : {}),
    ...(message ? { message } : {}),
  };
}

function recreatedCatalog(result) {
  return {
    ...(result.restored_catalog_ref
      ? { restored_catalog_ref: result.restored_catalog_ref }
      : {}),
  };
}

import { valuesEqual } from "./change-contracts.mjs";
import {
  nativeChangeNext,
  newDependencyNext,
  parseWindowRef,
  REDACTED_MARK,
  writeRejection,
} from "./change-refs.mjs";
import { CODE_DEPENDENCY_NOTE } from "./code-device-refs.mjs";
import {
  extractButtonPayload,
  isAllowedTelegramTextOption,
  isAllowedWindowButtonWindowKey,
  isZigbeeCoordinatorWindow,
  matchAllowedWindowButton,
  networkPollChoice,
  scalarEnvelope,
  THERMOSTAT_VALVE_CALIBRATION_PATTERN,
  THERMOSTAT_VALVE_CALIBRATION_STATUS_PATTERN,
} from "./native-option-contract.mjs";
import {
  homeRef as configuredHomeRef,
  isSensitiveNativeNode,
  SprutHubError,
  sanitizeNativeData,
} from "./spruthub-client.mjs";
import { VIRTUAL_DEVICE_DELETE } from "./virtual-device.mjs";
import {
  inspectXiaomiJoin,
  observeXiaomiJoinEffect,
  resolveMissingXiaomiJoinWindow,
  xiaomiJoinRefusalError,
  xiaomiJoinRoomDrifted,
} from "./xiaomi-join.mjs";

export const WINDOW_BUTTON = "window_button";

export function buttonWireValue(payload) {
  return { [payload.kind]: payload.value };
}

export async function getWindowButtonContract(client, input, hubSerial) {
  if (input.target_ref === undefined && input.option_key === undefined) {
    return {
      status: "ok",
      operation: WINDOW_BUTTON,
      contract: windowButtonContract(),
      restore_supported: false,
    };
  }
  if (
    input.target_ref !== undefined &&
    (typeof input.option_key !== "string" || input.option_key.length === 0)
  ) {
    const { windowKey } = parseWindowRef(input.target_ref, hubSerial);
    if (!isAllowedWindowButtonWindowKey(windowKey)) {
      throw unsupportedWindowButton();
    }
    return {
      status: "ok",
      operation: WINDOW_BUTTON,
      target_ref: input.target_ref,
      contract: windowButtonContract(),
      restore_supported: false,
    };
  }
  const inspected = await inspectWindowButton(
    client,
    input.target_ref,
    input.option_key,
    hubSerial,
  );
  return {
    status: "ok",
    operation: WINDOW_BUTTON,
    target_ref: input.target_ref,
    option_key: input.option_key,
    contract: windowButtonContract(inspected),
    restore_supported: false,
  };
}

export function telegramTextContractFields(windowKey, optionKey) {
  if (!isAllowedTelegramTextOption(windowKey, optionKey)) return {};
  if (optionKey === "BotApiUrl") {
    return {
      allowed_format:
        "empty string or absolute http:// or https:// URL without whitespace, control characters, or embedded credentials",
    };
  }
  if (optionKey === "ProxyPort") {
    return {
      allowed_format: "empty string or TCP port integer string from 1 to 65535",
    };
  }
  if (optionKey === "ProxyHost") {
    return {
      allowed_format:
        "empty string or plain host name or IP address without whitespace, control characters, URL syntax, or credentials",
    };
  }
  if (optionKey === "Name") {
    return {
      allowed_format:
        "non-empty plain display name without control characters or credentials",
    };
  }
  return {};
}

function hasAsciiControlChar(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateTelegramTextOptionValue(windowKey, optionKey, value) {
  if (!isAllowedTelegramTextOption(windowKey, optionKey)) return;
  if (typeof value !== "string") return;
  if (optionKey === "BotApiUrl") {
    if (value === "") return;
    if (hasAsciiControlChar(value) || /\s/.test(value)) {
      throw new SprutHubError(
        "invalid_native_value",
        "BotApiUrl must be an empty string or a valid http:// or https:// URL without whitespace, control characters, or embedded credentials.",
      );
    }
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new SprutHubError(
        "invalid_native_value",
        "BotApiUrl must be an empty string or a valid http:// or https:// URL without embedded credentials.",
      );
    }
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.hostname.length === 0
    ) {
      throw new SprutHubError(
        "invalid_native_value",
        "BotApiUrl must use http:// or https:// with a valid host.",
      );
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new SprutHubError(
        "invalid_native_value",
        "BotApiUrl must not contain an embedded username or password.",
      );
    }
    if (
      sanitizeNativeData(value) !== value ||
      sanitizeNativeData(parsed.href) !== parsed.href
    ) {
      throw new SprutHubError(
        "invalid_native_value",
        "BotApiUrl must not contain embedded credentials or tokens.",
      );
    }
    return;
  }
  if (optionKey === "ProxyPort") {
    if (value === "") return;
    if (
      !/^[1-9]\d{0,4}$/.test(value) ||
      Number(value) < 1 ||
      Number(value) > 65_535
    ) {
      throw new SprutHubError(
        "invalid_native_value",
        "ProxyPort must be an empty string or a TCP port integer string from 1 to 65535.",
      );
    }
    return;
  }
  if (optionKey === "ProxyHost") {
    if (value === "") return;
    if (
      hasAsciiControlChar(value) ||
      /\s/.test(value) ||
      /[/@?#]/.test(value) ||
      sanitizeNativeData(value) !== value
    ) {
      throw new SprutHubError(
        "invalid_native_value",
        "ProxyHost must be an empty string or a plain host name or IP address without whitespace, control characters, URL syntax, or credentials.",
      );
    }
    return;
  }
  if (optionKey === "Name") {
    if (value.trim().length === 0 || hasAsciiControlChar(value)) {
      throw new SprutHubError(
        "invalid_native_value",
        "Name must be a non-empty plain display name without control characters.",
      );
    }
    if (sanitizeNativeData(value) !== value) {
      throw new SprutHubError(
        "invalid_native_value",
        "Name must not contain credentials, tokens, or secret-shaped text.",
      );
    }
  }
}

export function windowButtonContract(inspected = null) {
  return {
    write: "window.update({windowKey, options: [{key, value}]})",
    fields: {
      target_ref: "window ref from get_entity",
      option_key:
        "allowlisted BUTTON/BUTTON_DANGER key from physical_configuration.commands",
      reason: "why the owner asked",
      value: "omit; button payload comes from the hub option",
    },
    ...(inspected
      ? {
          button: {
            key: inspected.optionKey,
            name: inspected.buttonName,
            kind: inspected.rule.id,
            requires_confirmation: inspected.requiresConfirmation,
          },
        }
      : {}),
    allowlist: {
      telegram: {
        window: "Notification/telegram_<id>/",
        buttons: {
          Login: "requires non-empty Token on hub; no confirmation prompt",
          Logout:
            "always sets tell_owner confirmation; stops Telegram notifications until logged in again",
        },
      },
      thermostat_valve_calibration: {
        window: "Controller/zigbee_<id>/Child/<child>/",
        buttons:
          "/<ep>/<cluster>_<name>/<attr>_ThermostatValveCalibration/<arg>",
      },
      network_poll: {
        window: "Controller/<id>/",
        buttons: {
          MeshAction:
            "the hub asks the network's routers one by one whom they hear; minutes for dozens of devices, and it adds radio traffic meanwhile",
        },
      },
      zigbee_repair: {
        window: "Controller/zigbee_<id>/Child/<child>/",
        buttons: {
          Repair:
            "re-pairs/re-interviews a ZigBee device in place, under the catalog template it already has; refuses ZigBee coordinator (short address 0000)",
        },
      },
      xiaomi_join: {
        window: "Controller/xiaomi_<id>/Child/<child>/",
        buttons: {
          joinButton:
            "joins an unpaired Xiaomi discovery child (optionally set joinRoom via window_option first); refuses already-joined main/linked children",
        },
      },
      physical_device_remove: {
        window: "Controller/(zigbee|xiaomi)_<id>/Child/<child>/",
        buttons: {
          Remove:
            "BUTTON_DANGER; audits linked accessories and dependencies (BLOCK, code/id lists, links, bridges, logics), returns tell_owner for one owner confirmation where the client cannot ask the owner itself, refuses ZigBee coordinator (short address 0000); the device's card may stay on the hub (accessories_remaining): next deletes it, unless the device is to be paired again; requires physical re-pairing to bring back",
        },
      },
    },
    repeat:
      "one send per prepared change; prepare a new change for each explicit button press",
    delivery: {
      not_sent: "transport confirmed nothing was sent; prepare again",
      acknowledged:
        "native window.update ACK received; effect read back: status applied when it worked, failed or uncertain with message and next when the press was taken but did not work or is not known to",
      rejected: "SprutHub returned an explicit error; never resent",
      unknown: "ACK lost; marked uncertain (hub_effect=unknown), never resent",
    },
    restore_supported: false,
    limitations: [
      "Only allowlisted buttons are pressed; extension-level Remove, DeleteAllAccessories, debug, and hub-settings buttons are refused.",
      "Button presses cannot be undone with restore_native_change.",
      "An unknown outcome after a lost reply is never resent automatically; check get_native_change first.",
    ],
  };
}

export async function inspectWindowButton(
  client,
  targetRef,
  optionKey,
  hubSerial,
) {
  const { windowKey } = parseWindowRef(targetRef, hubSerial);
  if (typeof optionKey !== "string" || optionKey.length === 0) {
    throw new SprutHubError(
      "option_key_required",
      "Select one window button option_key before reading its contract or preparing a button press.",
      "get_entity",
    );
  }
  if (!isAllowedWindowButtonWindowKey(windowKey)) {
    throw unsupportedWindowButton();
  }
  const window = await client.getWindow(windowKey);
  const rule = matchAllowedWindowButton(windowKey, optionKey);
  if (
    (rule?.id === "physical_device_remove" || rule?.id === "zigbee_repair") &&
    isZigbeeCoordinatorWindow(window)
  ) {
    throw zigbeeCoordinatorProtected(rule.id);
  }
  const matches = window.options.filter(({ key }) => key === optionKey);
  if (matches.length > 1) {
    throw new SprutHubError(
      "incompatible_response",
      "SprutHub returned the selected window button more than once.",
      "get_entity",
    );
  }
  if (matches.length === 1) {
    if (isSensitiveNativeNode(matches[0])) {
      throw new SprutHubError(
        "sensitive_native_data",
        "The selected window control contains sensitive native data.",
        "get_entity",
      );
    }
    if (!rule || matches[0].inputType !== rule.inputType) {
      throw unsupportedWindowButton();
    }
  }
  let xiaomiJoin = null;
  let xiaomiJoinBaseline = null;
  if (rule?.id === "xiaomi_join") {
    const inspectedJoin = await inspectXiaomiJoin({
      client,
      window,
      homeRef: configuredHomeRef(hubSerial),
      hubSerial,
      extensionKey: rule.extensionKey,
      childId: rule.childId,
    });
    if (!inspectedJoin.ok) {
      throw xiaomiJoinRefusalError(
        inspectedJoin.reason,
        inspectedJoin.spaceKey,
      );
    }
    xiaomiJoin = inspectedJoin.summary;
    xiaomiJoinBaseline = inspectedJoin.baseline;
  }
  if (matches.length === 0) {
    throw new SprutHubError(
      "window_button_not_found",
      "The selected window button was not found.",
      "get_entity",
    );
  }
  const option = matches[0];
  if (option.visible === false) {
    throw new SprutHubError(
      "window_button_hidden",
      "The selected window button is currently hidden in SprutHub (for example, Telegram Login is hidden while already logged in and Logout is hidden while logged out).",
      "get_entity",
    );
  }
  if (option.disabled === true) {
    throw new SprutHubError(
      "window_button_disabled",
      "The selected window button is currently disabled in SprutHub.",
      "get_entity",
    );
  }
  if (option.write !== true) {
    throw new SprutHubError(
      "insufficient_rights",
      "The selected window button is not writable.",
      "get_entity",
    );
  }
  const payload = extractButtonPayload(option);
  if (!payload) {
    throw new SprutHubError(
      "incompatible_response",
      "The selected window button has no supported scalar button payload.",
      "get_entity",
    );
  }
  if (rule.requiresTelegramToken && !hasNonEmptyTelegramToken(window)) {
    throw new SprutHubError(
      "telegram_token_missing",
      "Telegram bot token is missing or empty in SprutHub. Ask the owner to enter the bot token in the SprutHub app first, then try logging in again.",
      "ask_owner",
    );
  }
  const hasNativeConfirm =
    Array.isArray(option.validValues) &&
    option.validValues.some(
      ({ confirm }) => typeof confirm === "string" && confirm.length > 0,
    );
  const name =
    rule.id === "network_poll" ? networkPollChoice(option).name : option.name;
  const buttonName =
    typeof name === "string" && name.trim().length > 0
      ? sanitizeNativeData(name)
      : optionKey;
  const windowName =
    typeof window.label?.text === "string" &&
    window.label.text.trim().length > 0
      ? sanitizeNativeData(window.label.text)
      : null;
  return {
    window,
    windowKey,
    windowName,
    optionKey,
    rule,
    payload,
    buttonName,
    targetName: windowName ? `${windowName} / ${buttonName}` : buttonName,
    requiresConfirmation: rule.requiresConfirmation || hasNativeConfirm,
    extensionKey: rule.extensionKey,
    childId: rule.childId,
    ...(xiaomiJoin ? { xiaomiJoin, xiaomiJoinBaseline } : {}),
  };
}

export async function reverifyWindowButtonBeforeApply(client, change) {
  let window;
  if (change.button_kind === "physical_device_remove") {
    try {
      window = await client.nativeWindow(
        client.selectedSerial(),
        change.target.windowKey,
        Date.now() + client.timeoutMs,
      );
    } catch (error) {
      if (
        error instanceof SprutHubError &&
        (error.code === "request_rejected" || error.code === "not_found")
      ) {
        return { ok: false, conflict_reason: "window_button_not_found" };
      }
      throw error;
    }
    if (window === null) {
      return { ok: false, conflict_reason: "window_button_not_found" };
    }
    if (isZigbeeCoordinatorWindow(window)) {
      throw zigbeeCoordinatorProtected();
    }
  } else if (change.button_kind === "xiaomi_join") {
    try {
      window = await client.nativeWindow(
        client.selectedSerial(),
        change.target.windowKey,
        Date.now() + client.timeoutMs,
      );
    } catch (error) {
      if (
        error instanceof SprutHubError &&
        ((error.code === "request_rejected" &&
          error.protocolErrorCode === -32603) ||
          error.code === "not_found")
      ) {
        return resolveMissingXiaomiJoinWindow(client, change, error);
      }
      throw error;
    }
    if (window === null) {
      return resolveMissingXiaomiJoinWindow(client, change, null);
    }
  } else if (change.button_kind === "zigbee_repair") {
    try {
      window = await client.nativeWindow(
        client.selectedSerial(),
        change.target.windowKey,
        Date.now() + client.timeoutMs,
      );
    } catch (error) {
      if (
        error instanceof SprutHubError &&
        (error.code === "request_rejected" || error.code === "not_found")
      ) {
        return { ok: false, conflict_reason: "window_button_not_found" };
      }
      throw error;
    }
    if (window === null) {
      return { ok: false, conflict_reason: "window_button_not_found" };
    }
    if (isZigbeeCoordinatorWindow(window)) {
      throw zigbeeCoordinatorProtected("zigbee_repair");
    }
  } else {
    window = await client.getWindow(change.target.windowKey);
  }
  let currentXiaomiJoin = null;
  if (change.button_kind === "xiaomi_join") {
    currentXiaomiJoin = await inspectXiaomiJoin({
      client,
      window,
      homeRef: change.home_ref,
      hubSerial: client.selectedSerial(),
      extensionKey: change.extension_key,
      childId: change.xiaomi_join?.child_id,
      failOnReadError: true,
    });
    if (!currentXiaomiJoin.ok) {
      return { ok: false, conflict_reason: currentXiaomiJoin.reason };
    }
  }
  const matches = window.options.filter(({ key }) => key === change.option_key);
  if (matches.length === 0) {
    return { ok: false, conflict_reason: "window_button_not_found" };
  }
  if (matches.length > 1) {
    return { ok: false, conflict_reason: "window_button_changed" };
  }
  const option = matches[0];
  if (isSensitiveNativeNode(option)) {
    throw new SprutHubError(
      "sensitive_native_data",
      "The selected window control contains sensitive native data.",
      "get_entity",
    );
  }
  const rule = matchAllowedWindowButton(
    change.target.windowKey,
    change.option_key,
  );
  if (
    !rule ||
    rule.id !== change.button_kind ||
    option.inputType !== rule.inputType
  ) {
    return { ok: false, conflict_reason: "window_button_changed" };
  }
  if (option.visible === false) {
    return { ok: false, conflict_reason: "window_button_hidden" };
  }
  if (option.disabled === true) {
    return { ok: false, conflict_reason: "window_button_disabled" };
  }
  if (option.write !== true) {
    return { ok: false, conflict_reason: "window_button_not_writable" };
  }
  const payload = extractButtonPayload(option);
  if (!payload || !valuesEqual(payload, change.payload)) {
    return { ok: false, conflict_reason: "window_button_changed" };
  }
  if (rule.requiresTelegramToken && !hasNonEmptyTelegramToken(window)) {
    return { ok: false, conflict_reason: "telegram_token_missing" };
  }
  if (
    currentXiaomiJoin &&
    xiaomiJoinRoomDrifted(
      currentXiaomiJoin.baseline,
      change.xiaomi_join_baseline,
      currentXiaomiJoin.summary.selected_room,
      change.xiaomi_join?.selected_room,
    )
  ) {
    return { ok: false, conflict_reason: "join_room_changed" };
  }
  return {
    ok: true,
    window,
    ...(currentXiaomiJoin ? { xiaomiJoin: currentXiaomiJoin.summary } : {}),
  };
}

export function windowButtonTellOwner(inspected) {
  if (inspected.rule.id === "telegram_logout") {
    return "Logging out stops Telegram notifications and clears the active bot session until logged in again. Confirm with the owner before calling apply_native_change.";
  }
  if (inspected.requiresConfirmation) {
    return "This window button requires explicit owner confirmation before calling apply_native_change.";
  }
  return undefined;
}

export function classifyWindowButtonDelivery(error) {
  if (error instanceof SprutHubError && error.requestSent === false) {
    error.action = "restore_connection_then_prepare_native_change";
    return { status: "not_sent", failure: deliveryFailure(error) };
  }
  if (writeRejection(error)) {
    return { status: "rejected", rejection: deliveryFailure(error) };
  }
  return { status: "unknown" };
}

// The cards of a removed device whose window did not list them, by its id in
// accessory.get. accessory.list has no such id, so only the devices off the
// network are read: Remove leaves the card offline.
async function findUnlistedCards(client, change, listed) {
  const offline = (await client.listAccessories()).filter(
    ({ id, online }) => online !== true && !listed.includes(id),
  );
  const cards = await Promise.all(
    offline.map(({ id }) => client.getAccessoryOrNull(id)),
  );
  return cards
    .filter(
      (card) =>
        card?.extensionKey === change.extension_key &&
        card.deviceId === change.device_remove.child_id,
    )
    .map(({ id }) => id);
}

export async function observeWindowButtonEffect(client, change) {
  const checkedAt = new Date().toISOString();
  if (
    change.button_kind === "telegram_login" ||
    change.button_kind === "telegram_logout"
  ) {
    let extension = null;
    let extensionError = null;
    if (typeof change.extension_key === "string") {
      try {
        const result = await client.nativeExtension(
          client.selectedSerial(),
          change.extension_key,
          Date.now() + client.timeoutMs,
        );
        extension = result.extension;
      } catch (error) {
        extensionError = readbackErrorSummary(error);
      }
    }
    let window = null;
    let windowError = null;
    try {
      window = await client.getWindow(change.target.windowKey);
    } catch (error) {
      windowError = readbackErrorSummary(error);
    }
    const observedEffect = {
      extension_state:
        extension && typeof extension.state === "string"
          ? sanitizeNativeData(extension.state)
          : null,
      enabled:
        extension && typeof extension.enabled === "boolean"
          ? extension.enabled
          : null,
      window_error:
        window &&
        typeof window.label?.error === "string" &&
        window.label.error.trim().length > 0
          ? sanitizeNativeData(window.label.error)
          : null,
      login_visible: window ? buttonVisibility(window, "Login") : null,
      logout_visible: window ? buttonVisibility(window, "Logout") : null,
    };
    const readbackError =
      extensionError || windowError
        ? {
            ...(extensionError ? { extension: extensionError } : {}),
            ...(windowError ? { window: windowError } : {}),
          }
        : undefined;
    const verification = readbackError
      ? {
          checked_at: checkedAt,
          fresh: false,
          result: "readback_incomplete",
          error: extensionError?.code ?? windowError?.code ?? "readback_failed",
        }
      : {
          checked_at: checkedAt,
          fresh: true,
          result: "telegram_effect_observed",
        };
    return { observedEffect, readbackError, verification };
  }

  if (change.button_kind === "physical_device_remove") {
    let windowAbsent = null;
    let windowError = null;
    try {
      const window = await client.nativeWindow(
        client.selectedSerial(),
        change.target.windowKey,
        Date.now() + client.timeoutMs,
      );
      windowAbsent = window === null;
    } catch (error) {
      if (
        error instanceof SprutHubError &&
        (error.code === "request_rejected" || error.code === "not_found")
      ) {
        // Live temp-scenario probe on SprutHub 3.0.0 rev 20131 (25.11.2026)
        // returned request_rejected on window.get after Remove.
        windowAbsent = true;
      } else {
        windowError = readbackErrorSummary(error);
      }
    }

    let childAbsent = null;
    let childError = null;
    const childId = change.device_remove?.child_id;
    if (
      typeof change.extension_key === "string" &&
      typeof childId === "string"
    ) {
      try {
        // Asked by its id: a list that is not whole may leave it out.
        const { child } = await client.nativeExtensionChild(
          client.selectedSerial(),
          change.extension_key,
          childId,
          Date.now() + client.timeoutMs,
        );
        childAbsent = child === null;
        // Kept in the change: a later read that fails does not undo it.
        if (change.native_write_sent) change.child_absent_read = childAbsent;
      } catch (error) {
        childError = readbackErrorSummary(error);
        // An earlier version kept it only in the effect replaced below.
        change.child_absent_read ??= change.observed_effect?.child_absent;
      }
    }

    const accessoriesAbsent = [];
    const accessoriesRemaining = [];
    const accessoryErrors = [];
    const homeRef = change.home_ref;
    const listed = change.device_remove_baseline?.linked_accessory_ids ?? [];
    // Kept in the change: a card found once stays known until it is read gone,
    // whatever a later read or search fails to show.
    let found = change.found_card_ids ?? [];
    let searchError = null;
    const isSearched =
      windowAbsent !== false &&
      change.device_remove?.linked_accessories_unconfirmed === true;
    if (isSearched) {
      try {
        const cards = await findUnlistedCards(client, change, listed);
        found = [...new Set([...found, ...cards])];
        if (found.length > 0) change.found_card_ids = found;
      } catch (error) {
        searchError = readbackErrorSummary(error);
      }
    }
    const cardsKnown = !isSearched || found.length > 0;
    for (const id of [...listed, ...found]) {
      const ref = `${homeRef}/accessory/${id}`;
      try {
        const accessory = await client.getAccessoryOrNull(id);
        if (accessory === null) {
          accessoriesAbsent.push(ref);
        } else {
          accessoriesRemaining.push(ref);
        }
      } catch (error) {
        accessoryErrors.push({ ref, ...readbackErrorSummary(error) });
      }
    }

    const observedEffect = {
      window_absent: windowAbsent,
      child_absent: childAbsent,
      accessories_absent: accessoriesAbsent,
      accessories_remaining: accessoriesRemaining,
      ...(cardsKnown ? {} : { cards_known: false }),
    };
    const readbackError =
      windowError || childError || searchError || accessoryErrors.length > 0
        ? {
            ...(searchError ? { card_search: searchError } : {}),
            ...(windowError ? { window: windowError } : {}),
            ...(childError ? { extension_children: childError } : {}),
            ...(accessoryErrors.length > 0
              ? { accessories: accessoryErrors }
              : {}),
          }
        : undefined;
    const verification = readbackError
      ? {
          checked_at: checkedAt,
          fresh: false,
          result: "readback_incomplete",
          error:
            windowError?.code ??
            childError?.code ??
            searchError?.code ??
            accessoryErrors[0]?.code ??
            "readback_failed",
        }
      : {
          checked_at: checkedAt,
          fresh: true,
          result:
            windowAbsent === true &&
            childAbsent !== false &&
            accessoriesRemaining.length === 0
              ? cardsKnown
                ? "device_removal_observed"
                : "device_removed_cards_unknown"
              : windowAbsent === true ||
                  childAbsent === true ||
                  accessoriesAbsent.length > 0
                ? "device_removal_partial"
                : "device_still_present",
        };
    return { observedEffect, readbackError, verification };
  }

  if (change.button_kind === "xiaomi_join") {
    return observeXiaomiJoinEffect(client, change, {
      checkedAt,
      readbackErrorSummary,
    });
  }

  if (change.button_kind === "network_poll") {
    try {
      const { label } = await client.getWindow(change.target.windowKey);
      return {
        observedEffect: { hub_status: sanitizeNativeData(label?.status ?? "") },
        verification: {
          checked_at: checkedAt,
          fresh: true,
          result: "network_poll_observed",
        },
      };
    } catch (error) {
      const readbackError = readbackErrorSummary(error);
      return {
        observedEffect: { hub_status: null },
        readbackError: { window: readbackError },
        verification: {
          checked_at: checkedAt,
          fresh: false,
          result: "readback_incomplete",
          error: readbackError.code,
        },
      };
    }
  }

  if (change.button_kind === "zigbee_repair") {
    let window = null;
    let windowError = null;
    try {
      window = await client.getWindow(change.target.windowKey);
    } catch (error) {
      windowError = readbackErrorSummary(error);
    }
    let child = null;
    let childError = null;
    const childId =
      change.child_id ??
      /^Controller\/zigbee_[^/]+\/Child\/([^/]+)\/$/.exec(
        change.target?.windowKey ?? "",
      )?.[1];
    if (
      typeof change.extension_key === "string" &&
      typeof childId === "string"
    ) {
      try {
        const result = await client.nativeExtensionChild(
          client.selectedSerial(),
          change.extension_key,
          childId,
          Date.now() + client.timeoutMs,
        );
        child = result.child;
      } catch (error) {
        childError = readbackErrorSummary(error);
      }
    }
    const observedEffect = {
      window_status:
        window &&
        typeof window.label?.status === "string" &&
        window.label.status.trim().length > 0
          ? sanitizeNativeData(window.label.status)
          : null,
      window_error:
        window &&
        typeof window.label?.error === "string" &&
        window.label.error.trim().length > 0
          ? sanitizeNativeData(window.label.error)
          : null,
      repair_visible: window ? buttonVisibility(window, "Repair") : null,
      ...(child
        ? {
            child_online:
              typeof child.online === "boolean" ? child.online : null,
            child_status:
              typeof child.status === "string" && child.status.trim().length > 0
                ? sanitizeNativeData(child.status)
                : null,
          }
        : {}),
    };
    const readbackError =
      windowError || childError
        ? {
            ...(windowError ? { window: windowError } : {}),
            ...(childError ? { extension_child: childError } : {}),
          }
        : undefined;
    const verification = readbackError
      ? {
          checked_at: checkedAt,
          fresh: false,
          result: "readback_incomplete",
          error: windowError?.code ?? childError?.code ?? "readback_failed",
        }
      : {
          checked_at: checkedAt,
          fresh: true,
          result: "zigbee_repair_observed",
        };
    return { observedEffect, readbackError, verification };
  }

  // Thermostat valve calibration readback.
  let window = null;
  let windowError = null;
  try {
    window = await client.getWindow(change.target.windowKey);
  } catch (error) {
    windowError = readbackErrorSummary(error);
  }
  const calibrationStatus = window
    ? readCalibrationStatus(window, change.option_key)
    : null;
  const readbackError = windowError ? { window: windowError } : undefined;
  const verification = readbackError
    ? {
        checked_at: checkedAt,
        fresh: false,
        result: "readback_incomplete",
        error: windowError.code,
      }
    : {
        checked_at: checkedAt,
        fresh: true,
        result: "calibration_status_observed",
      };
  return {
    observedEffect: { calibration_status: calibrationStatus },
    readbackError,
    verification,
  };
}

const LOOK_AGAIN = "get_native_change reads it again without pressing.";
const STILL_THERE = `the device is still in its controller (observed_effect.child_absent: false): it is not deleted, and its cards are not to be deleted yet. ${LOOK_AGAIN}`;

// The hub took the press; what was read after it may still say it did not
// work ("failed"), or not say what happened ("uncertain"), as when no reply
// came to the press. null when the press was not taken or nothing speaks
// against it.
export function buttonShortfall(change) {
  if (change.status === "uncertain") {
    return {
      status: "uncertain",
      message: `SprutHub did not answer the button press, so whether it worked is not known; it is not sent again. Judge by observed_effect${change.observed_effect?.child_absent === false ? `: ${STILL_THERE}` : `. ${LOOK_AGAIN}`}`,
    };
  }
  if (change.status !== "applied" || change.native_acknowledged !== true) {
    return null;
  }
  const effect = change.observed_effect ?? {};
  const failed = (message) => ({ status: "failed", message });
  const unknown = {
    status: "uncertain",
    message: `SprutHub took the button press, but what came of it could not be read (readback_error). Do not call it done. ${LOOK_AGAIN}`,
  };
  const unread = change.readback_error !== undefined;
  const reason = effect.window_error ? ` («${effect.window_error}»)` : "";
  switch (change.button_kind) {
    case "telegram_login":
      if (effect.extension_state === "FAILED" || effect.window_error) {
        return failed(
          `The button was pressed, but Telegram is not logged in${reason}. It may still be connecting: ${LOOK_AGAIN} If it stays so, the bot token or the way to Telegram (proxy, BotApiUrl) is wrong: the owner checks the token in the SprutHub app, then press Login again with a new change.`,
        );
      }
      return effect.extension_state === "LOADED" ||
        effect.logout_visible === true
        ? null
        : unknown;
    case "telegram_logout":
      if (effect.login_visible === true) return null;
      return effect.logout_visible === true
        ? failed(
            `The button was pressed, but Telegram is still logged in. ${LOOK_AGAIN}`,
          )
        : unknown;
    case "zigbee_repair":
      if (effect.child_online === false || effect.window_error) {
        return failed(
          `The button was pressed, but the device ${effect.child_online === false ? "is offline, so it was not re-paired" : "reports an error"}${reason}. Have the owner check its power and wake it if it runs on a battery. ${LOOK_AGAIN} When it is online, press Repair again with a new change.`,
        );
      }
      return unread ? unknown : null;
    case "xiaomi_join":
      if (
        effect.space_key === "main" ||
        effect.created_accessories?.length > 0
      ) {
        return null;
      }
      return unread
        ? unknown
        : {
            status: "uncertain",
            message: `The button was pressed, but the device is not joined yet${effect.online === false ? ": it is offline. Have the owner check its power and network" : ""}. ${LOOK_AGAIN} If it stays so, press joinButton again with a new change.`,
          };
    case "physical_device_remove":
      if (effect.child_absent === true) return null;
      return effect.child_absent === false
        ? failed(`The button was pressed, but ${STILL_THERE}`)
        : unknown;
    default: {
      // Thermostats number the states differently: only the name tells.
      const label = effect.calibration_status?.label ?? "";
      if (/ошибк|error/i.test(label)) {
        return failed(
          `The button was pressed, but the thermostat reports «${label}»: the valve is not calibrated. ${LOOK_AGAIN} If it stays so, have the owner check how the thermostat sits on the valve, then press again with a new change.`,
        );
      }
      return unread ? unknown : null;
    }
  }
}

export function publicWindowButtonChange(change, { verification } = {}) {
  const effectiveVerification =
    verification !== undefined ? verification : change.last_verification;
  const isCalibration = change.button_kind === "thermostat_valve_calibration";
  const isZigbeeRepair = change.button_kind === "zigbee_repair";
  const isDeviceRemove = change.button_kind === "physical_device_remove";
  const isXiaomiJoin = change.button_kind === "xiaomi_join";
  const shortfall = buttonShortfall(change);
  const status = shortfall?.status ?? change.status;
  return {
    status,
    ...(shortfall
      ? {
          message: shortfall.message,
          next: nativeChangeNext(`spruthub-change://native/${change.id}`),
        }
      : {}),
    change_ref: `spruthub-change://native/${change.id}`,
    operation: WINDOW_BUTTON,
    reason: change.reason,
    target_ref: change.target_ref,
    option_key: change.option_key,
    button: {
      key: change.option_key,
      name: change.button_name,
      kind: change.button_kind,
      requires_confirmation: change.requires_confirmation === true,
    },
    ...(change.device_remove
      ? { device_remove: structuredClone(change.device_remove) }
      : {}),
    ...(change.xiaomi_join
      ? { xiaomi_join: structuredClone(change.xiaomi_join) }
      : {}),
    native_write_sent: change.native_write_sent,
    native_acknowledged: change.native_acknowledged,
    ...(status === "uncertain" ? { hub_effect: "unknown" } : {}),
    command_delivery: {
      ...structuredClone(change.button_delivery),
      native_acknowledged: change.native_acknowledged === true,
    },
    ...(change.write_intent
      ? { write_intent: structuredClone(change.write_intent) }
      : {}),
    ...(change.observed_effect
      ? { observed_effect: structuredClone(change.observed_effect) }
      : {}),
    ...(change.readback_error
      ? { readback_error: structuredClone(change.readback_error) }
      : {}),
    ...(effectiveVerification ? { verification: effectiveVerification } : {}),
    ...(change.conflict_reason
      ? { conflict_reason: change.conflict_reason }
      : {}),
    ...remainingCardNext(change),
    ...newDependencyNext(change),
    restore_supported: false,
    limitations: [
      "Preparation and read-only inspection do not press the button.",
      ...(isDeviceRemove
        ? [
            "Removing a physical device cannot be undone automatically with restore_native_change; bringing it back requires physical re-pairing.",
            "On the owner's hub Remove left the card of a ZigBee lamp behind, offline (22.12.2026); removing a Xiaomi child has not been observed.",
            "Scenarios and code still mentioning removed accessory IDs remain on the hub and will no longer reach the device.",
            CODE_DEPENDENCY_NOTE,
          ]
        : isXiaomiJoin
          ? [
              "Joining a physical Xiaomi device cannot be undone automatically with restore_native_change; if the owner asks to remove it from SprutHub later, use window_button Remove on the child window.",
              "Live SprutHub response and events for pressing joinButton on a Xiaomi discovery child have not yet been observed on a live hub (the owner's discovery child was offline).",
              "Offline Xiaomi devices may fail to join or remain unjoined in discovery until reachable; observed_effect reflects the subsequent readback and may still be settling.",
            ]
          : [
              "A window button press cannot be undone automatically with restore_native_change.",
              ...(isCalibration
                ? [
                    "Valve calibration runs physically on the thermostat valve after SprutHub acknowledges the button press; window readback only reflects what the hub currently reports and does not prove mechanical calibration completed.",
                  ]
                : isZigbeeRepair
                  ? [
                      "ZigBee Repair (re-pairing/re-interviewing) runs asynchronously on the controller and device after SprutHub acknowledges the button press; window and child readback only reflects what the hub currently reports and does not prove re-interview completed.",
                    ]
                  : change.button_kind === "network_poll"
                    ? [
                        "The hub polls the routers one by one after it takes the press: about 8 minutes for 58 of them on the owner's hub. hub_status tells how far it is; read the controller with get_entity include network, whose neighbours fill in meanwhile.",
                      ]
                    : [
                        "An acknowledged Telegram Login or Logout button press triggers asynchronous hub state changes; observed_effect reflects the subsequent readback and may still be settling.",
                      ]),
            ]),
      ...readbackErrorLimitation(change),
      "An unknown outcome after a lost reply is never resent automatically; check get_native_change before preparing a new press.",
    ],
  };
}

// Remove takes the device out of its controller; the hub keeps its cards.
function remainingCardNext(change) {
  const effect = change.observed_effect;
  if (effect?.child_absent !== true) return {};
  const cards = effect.accessories_remaining ?? [];
  if (effect.cards_known === false && cards.length === 0) {
    return {
      message:
        "SprutHub did not say which card on the hub was this device's, and none was found: whether one stays is not known, so do not call the device deleted whole. get_native_change looks again.",
    };
  }
  if (!change.native_write_sent || cards.length === 0) return {};
  return {
    message: `The device left its controller, but ${cards.length} card(s) of it stay on the hub (observed_effect.accessories_remaining): it is not deleted whole. To get rid of it, delete each card; next is the first. To pair it again (a new template), keep them.`,
    next: {
      tool: "prepare_native_change",
      arguments: {
        operation: VIRTUAL_DEVICE_DELETE,
        target_ref: cards[0],
        reason: change.reason,
      },
      when: "the owner wants to get rid of the device, not to pair it again",
    },
  };
}

function readbackErrorLimitation(change) {
  if (!change.readback_error) return [];
  if (change.native_acknowledged === true) {
    return [
      "SprutHub acknowledged the button press, but post-ACK readback failed or was incomplete (see readback_error). Do not assume nothing was sent; check get_native_change to refresh observed_effect.",
    ];
  }
  if (
    change.native_write_sent === true &&
    (change.status === "uncertain" || change.status === "applying")
  ) {
    return [
      "The button press was sent without a confirmed hub reply, and reading back the current state also failed or was incomplete (see readback_error). The hub effect is unknown; check get_native_change later instead of blindly resending.",
    ];
  }
  return [
    "Refreshing the current window or extension state failed or was incomplete (see readback_error). This read did not send or acknowledge a button press; check get_native_change again later.",
  ];
}

export function zigbeeCoordinatorProtected(
  buttonKind = "physical_device_remove",
) {
  return new SprutHubError(
    "zigbee_coordinator_protected",
    buttonKind === "zigbee_repair"
      ? "This ZigBee child is the ZigBee network coordinator (short address 0000) and cannot be re-paired. Nothing was written."
      : "This ZigBee child is the ZigBee network coordinator (short address 0000) and cannot be removed. Removing the coordinator would break the ZigBee network. Nothing was written.",
    "get_entity",
  );
}

function unsupportedWindowButton() {
  return new SprutHubError(
    "unsupported_window_button",
    "Only allowlisted window buttons (Telegram Login/Logout, a controller's network poll, ZigBee thermostat valve calibration, ZigBee child Repair, Xiaomi child joinButton, and ZigBee/Xiaomi controller child Remove) are supported; extension-level Remove, destructive hub/controller buttons, debug buttons, and other window buttons are refused.",
    "get_entity",
  );
}

function hasNonEmptyTelegramToken(window) {
  const tokenOption = window.options.find(({ key }) => key === "Token");
  return (
    typeof tokenOption?.value?.stringValue === "string" &&
    tokenOption.value.stringValue.trim().length > 0 &&
    !tokenOption.value.stringValue.includes(REDACTED_MARK)
  );
}

function buttonVisibility(window, key) {
  const option = window.options.find((entry) => entry.key === key);
  return option ? option.visible !== false : null;
}

function readCalibrationStatus(window, buttonKey) {
  const buttonMatch = THERMOSTAT_VALVE_CALIBRATION_PATTERN.exec(buttonKey);
  const prefix = buttonMatch?.[1] ?? "";
  const statusOption =
    window.options.find(
      (option) =>
        prefix.length > 0 &&
        option.key.startsWith(prefix) &&
        THERMOSTAT_VALVE_CALIBRATION_STATUS_PATTERN.test(option.key),
    ) ??
    window.options.find((option) =>
      THERMOSTAT_VALVE_CALIBRATION_STATUS_PATTERN.test(option.key),
    );
  if (!statusOption || isSensitiveNativeNode(statusOption)) return null;
  const typed = scalarEnvelope(statusOption.value);
  if (!typed) return null;
  let label = null;
  if (Array.isArray(statusOption.validValues)) {
    const matched = statusOption.validValues.find((candidate) => {
      const candidateTyped = scalarEnvelope(candidate?.value);
      return candidateTyped && valuesEqual(candidateTyped, typed);
    });
    if (typeof matched?.name === "string" && matched.name.length > 0) {
      label = sanitizeNativeData(matched.name);
    }
  }
  return {
    value: sanitizeNativeData(typed.value),
    label,
  };
}

function deliveryFailure(error) {
  return {
    code: error.code,
    ...(error.protocolErrorCode !== undefined
      ? { protocol_code: error.protocolErrorCode }
      : {}),
    ...(error.action ? { action: error.action } : {}),
  };
}

function readbackErrorSummary(error) {
  if (error instanceof SprutHubError) {
    return {
      code: error.code,
      message: sanitizeNativeData(error.message),
    };
  }
  return {
    code: "readback_failed",
    message: "Post-write readback failed.",
  };
}

import { setTimeout as sleep } from "node:timers/promises";
import { validateReadSelection } from "./read-selection.mjs";
import { SprutHubError, sanitizeAgentOutput } from "./spruthub-client.mjs";
import { SprutHubConnection } from "./spruthub-connection.mjs";

const RETRYABLE_CODES = new Set([
  "authentication_delayed",
  "connection_closed",
  "connection_failed",
  "invalid_message",
  "timeout",
]);

// Below QUIET_MS (home-state.mjs), after which the client replaces a silent
// connection: a home at rest keeps its own.
const CHECK_EVERY_MS = 55_000;
const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 60_000;
// The hub refused the login, or the session a login just gave: a further
// attempt may log in again, and each login brings its block of the account
// nearer.
const LOGIN_REFUSED = new Set([
  "authentication_delayed",
  "authentication_failed",
]);
const REFUSED_RETRY_MS = 15 * 60_000;

export function createSprutHubReader({
  env = process.env,
  connection = new SprutHubConnection({ env }),
} = {}) {
  let client;
  const closed = new AbortController();

  return {
    // Follows the home until close(). onNotification gets each message the hub
    // shows its clients, a scenario's notify with mode MESSAGE among them, as
    // { text, created, icon, level }; what comes without a connection is lost.
    // onConnection gets true when the home answers and false with the error
    // when it does not or the connection is gone.
    async watch({
      onNotification,
      onConnection = () => {},
      checkEveryMs = CHECK_EVERY_MS,
    }) {
      const { signal } = closed;
      let retryMs = FIRST_RETRY_MS;
      let gone;
      let isListening = false;
      while (!signal.aborted) {
        try {
          const active = await connection.getClient();
          if (signal.aborted) return await active.close();
          client = active;
          if (!isListening) {
            isListening = true;
            active.onNativeEvent(({ server }) => {
              if (server?.message) {
                onNotification(safeResult(server.message, connection));
              }
            });
            active.onConnectionGone(() =>
              gone?.abort(
                new SprutHubError(
                  "connection_closed",
                  "The connection to SprutHub is gone.",
                ),
              ),
            );
          }
          // The hub sends events only to who has asked the home something, and
          // a connection may die without closing.
          await active.listRooms();
          gone = new AbortController();
          retryMs = FIRST_RETRY_MS;
          onConnection(true);
          await sleep(checkEveryMs, null, {
            signal: AbortSignal.any([signal, gone.signal]),
          });
        } catch (error) {
          if (signal.aborted) return;
          // An interrupted wait carries the loss as its cause.
          const failure = publicError(error.cause ?? error);
          onConnection(false, failure);
          const pauseMs = LOGIN_REFUSED.has(failure.code)
            ? REFUSED_RETRY_MS
            : retryMs;
          await sleep(pauseMs, null, { signal }).catch(() => {});
          retryMs = Math.min(retryMs * 2, LAST_RETRY_MS);
        }
      }
    },

    async read(selection) {
      const normalized = validateReadSelection(selection);
      let activeClient;
      try {
        activeClient = client ??= await connection.getClient();
      } catch (error) {
        return safeResult(
          {
            status: "error",
            readings: normalized.readings.map(({ ref, label }) => ({
              ref,
              label,
              status: "error",
              error: publicError(error),
            })),
          },
          connection,
        );
      }

      const readings = await Promise.all(
        normalized.readings.map(async ({ ref, label }) => {
          try {
            return normalizeReading(await activeClient.getEntity(ref), {
              ref,
              label,
            });
          } catch (error) {
            return { ref, label, status: "error", error: publicError(error) };
          }
        }),
      );
      const successful = readings.filter(
        ({ status }) => status === "ok" || status === "unavailable",
      ).length;
      return safeResult(
        {
          status:
            successful === readings.length
              ? "ok"
              : successful === 0
                ? "error"
                : "degraded",
          readings,
        },
        connection,
      );
    },

    async close() {
      closed.abort();
      if (!client) return;
      const activeClient = client;
      client = undefined;
      await activeClient.close();
    },
  };
}

function normalizeReading(result, selected) {
  const entity = result?.entity;
  if (
    result?.status !== "ok" ||
    entity?.kind !== "characteristic" ||
    entity.ref !== selected.ref ||
    typeof entity.type !== "string"
  ) {
    throw new SprutHubError(
      "incompatible_response",
      "SprutHub returned an incompatible selected reading.",
    );
  }
  if (entity.redacted === true || entity.capabilities?.read !== true) {
    throw new SprutHubError(
      "reading_unavailable",
      "The selected SprutHub characteristic is not readable.",
      "choose_readable_characteristic",
    );
  }
  const current = entity.current_value;
  if (
    !current ||
    (!["boolean", "number", "string"].includes(typeof current.value) &&
      current.value !== null)
  ) {
    throw new SprutHubError(
      "incompatible_response",
      "SprutHub returned an incompatible selected value.",
    );
  }
  const choices = entity.capabilities.valid_values ?? [];
  const choice =
    current.enum ??
    choices.find(({ value }) => Object.is(value, current.value)) ??
    null;
  const observedAt = result.freshness?.hubResponseReceivedAt;
  if (
    typeof observedAt !== "string" ||
    !Number.isFinite(Date.parse(observedAt))
  ) {
    throw new SprutHubError(
      "incompatible_response",
      "SprutHub did not provide a valid response time for the selected value.",
    );
  }
  return {
    ...selected,
    status: entity.available === false ? "unavailable" : "ok",
    type: entity.type,
    value: current.value,
    unit: entity.capabilities.unit ?? null,
    enum: choice ? { key: choice.key, name: choice.name } : null,
    available: entity.available !== false,
    observed_at: observedAt,
    measured_at: current.source_timestamp ?? null,
  };
}

function publicError(error) {
  if (error instanceof SprutHubError) {
    return {
      code: error.code,
      message: error.message,
      retryable: RETRYABLE_CODES.has(error.code),
      ...(error.action ? { action: error.action } : {}),
    };
  }
  return {
    code: "internal_error",
    message: "Could not read the selected SprutHub value.",
    retryable: false,
  };
}

function safeResult(result, connection) {
  return sanitizeAgentOutput(result, connection.secrets ?? []);
}

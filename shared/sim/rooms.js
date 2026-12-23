// Room / mode limits shared by the Worker, tests, and (via copy) SQL.
import { ALLOWED_MAX_PLAYERS, ROOMS_PER_MODE, isAllowedMaxPlayers } from "./constants.js";

export function assertMaxPlayers(maxPlayers) {
  const n = Number(maxPlayers);
  if (!isAllowedMaxPlayers(n)) {
    const err = new Error("max_players must be 2 or 5");
    err.code = "invalid_max_players";
    throw err;
  }
  return n;
}

export function roomsAtCapacity(openRoomCount, cap = ROOMS_PER_MODE) {
  return Number(openRoomCount) >= cap;
}

export function roomLimitError(maxPlayers) {
  return `rooms_full: all ${ROOMS_PER_MODE} ${maxPlayers}-player rooms are full`;
}

export { ALLOWED_MAX_PLAYERS, ROOMS_PER_MODE, isAllowedMaxPlayers };

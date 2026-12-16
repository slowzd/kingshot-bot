import { splitMessage } from "./format.ts";
import { parsePowerSnapshot } from "./mightpulse.ts";

export const BRACKET_FIRST = 2328;
export const BRACKET_LAST = 2428;
export const BRACKET_SIZE = BRACKET_LAST - BRACKET_FIRST + 1;
export const MAX_PLAYER_COUNT = 101;
const DEFAULT_PLAYER_COUNT = 20;
const PLAYER_BOARD_LIMIT = 100;
const ALLIANCE_LIMIT = 5;
const REQUEST_CONCURRENCY = 5;

export interface KingdomPower {
  kingdom: number;
  power: number;
}

export interface PlayerPower {
  id: number;
  kingdom: number;
  name: string;
  power: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPower(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseKingdom(data: unknown, kingdom: number): KingdomPower {
  if (!isRecord(data) || ("ok" in data && data.ok !== true) || data.kid !== kingdom
    || data.stats_pending !== false || !isPower(data.power)) {
    throw new Error(`Mightpulse has no valid total power for kingdom ${kingdom}.`);
  }
  return { kingdom, power: data.power };
}

function parseTopAlliancePower(data: unknown, kingdom: number): KingdomPower {
  const alliances = parsePowerSnapshot(data, kingdom, ALLIANCE_LIMIT).alliances;
  if (alliances.length !== ALLIANCE_LIMIT
    || alliances.some((alliance, index) => alliance.rank !== index + 1)) {
    throw new Error(`Mightpulse has an incomplete top ${ALLIANCE_LIMIT} alliance ranking for kingdom ${kingdom}.`);
  }
  const power = alliances.reduce((total, alliance) => total + alliance.power, 0);
  if (!Number.isSafeInteger(power)) {
    throw new Error(`Mightpulse returned an invalid alliance power total for kingdom ${kingdom}.`);
  }
  return { kingdom, power };
}

function parsePlayers(data: unknown, kingdom: number, limit: number): PlayerPower[] {
  if (!isRecord(data) || ("ok" in data && data.ok !== true) || data.kid !== kingdom
    || !isRecord(data.boards)) {
    throw new Error(`Mightpulse returned invalid rankings for kingdom ${kingdom}.`);
  }
  const board = data.boards["3"];
  if (!isRecord(board) || board.type !== 3 || !Array.isArray(board.rows)) {
    throw new Error(`Mightpulse has no Personal Power board for kingdom ${kingdom}.`);
  }

  const players: (PlayerPower & { rank: number })[] = [];
  const ranks = new Set<number>();
  const ids = new Set<number>();
  for (const row of board.rows) {
    if (!isRecord(row) || typeof row.rank !== "number" || !Number.isSafeInteger(row.rank) || row.rank < 1) {
      throw new Error(`Mightpulse returned an invalid player rank for kingdom ${kingdom}.`);
    }
    if (row.rank > limit) continue;
    if (ranks.has(row.rank) || typeof row.uid !== "number" || !Number.isSafeInteger(row.uid)
      || row.uid < 1 || ids.has(row.uid) || row.kid !== kingdom
      || typeof row.nick_name !== "string" || !row.nick_name.trim() || !isPower(row.score)) {
      throw new Error(`Mightpulse returned an invalid player power row for kingdom ${kingdom}.`);
    }
    ranks.add(row.rank);
    ids.add(row.uid);
    players.push({ id: row.uid, kingdom, name: row.nick_name.trim(), power: row.score, rank: row.rank });
  }
  if (ranks.size !== limit) {
    throw new Error(`Mightpulse has fewer than ${limit} ranked players for kingdom ${kingdom}.`);
  }
  players.sort((a, b) => a.rank - b.rank);
  if (players.some((player, index) => index > 0 && player.power > players[index - 1].power)) {
    throw new Error(`Mightpulse returned out-of-order player power ranks for kingdom ${kingdom}.`);
  }
  return players;
}

async function fetchBracket<T>(
  suffix: string,
  parse: (data: unknown, kingdom: number) => T,
  fetcher: typeof fetch,
): Promise<T[]> {
  const results: T[] = [];
  let next = BRACKET_FIRST;
  let failure: Error | undefined;

  async function worker(): Promise<void> {
    while (next <= BRACKET_LAST && !failure) {
      const kingdom = next++;
      try {
        const response = await fetcher(`https://mightpulse.com/api/kingdoms/${kingdom}${suffix}`, {
          headers: { Accept: "application/json", "User-Agent": "kingshot-stratforge-bot/1.0" },
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        results.push(parse(await response.json(), kingdom));
      } catch (error) {
        failure ??= new Error(`Could not load kingdom ${kingdom}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  }

  await Promise.all(Array.from({ length: REQUEST_CONCURRENCY }, () => worker()));
  if (failure) throw failure;
  return results;
}

export async function fetchKingdomRanking(fetcher: typeof fetch = fetch): Promise<KingdomPower[]> {
  const kingdoms = await fetchBracket("", parseKingdom, fetcher);
  return kingdoms.sort((a, b) => b.power - a.power || a.kingdom - b.kingdom);
}

export async function fetchTopAllianceKingdomRanking(fetcher: typeof fetch = fetch): Promise<KingdomPower[]> {
  const kingdoms = await fetchBracket("/ingame-ranks", parseTopAlliancePower, fetcher);
  return kingdoms.sort((a, b) => b.power - a.power || a.kingdom - b.kingdom);
}

export async function fetchPlayerRanking(
  limit = DEFAULT_PLAYER_COUNT,
  fetcher: typeof fetch = fetch,
): Promise<PlayerPower[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PLAYER_COUNT) {
    throw new Error(`Player count must be between 1 and ${MAX_PLAYER_COUNT}.`);
  }
  const perKingdom = Math.min(limit, PLAYER_BOARD_LIMIT);
  const kingdoms = await fetchBracket("/ingame-ranks", (data, kingdom) => parsePlayers(data, kingdom, perKingdom), fetcher);
  const unique = new Map<number, PlayerPower>();
  for (const player of kingdoms.flat()) {
    const previous = unique.get(player.id);
    if (!previous || player.power > previous.power
      || (player.power === previous.power && player.kingdom < previous.kingdom)) {
      unique.set(player.id, player);
    }
  }
  const ranked = [...unique.values()].sort((a, b) => b.power - a.power || a.id - b.id);
  if (ranked.length < limit) {
    throw new Error(`Mightpulse has fewer than ${limit} unique ranked players in the bracket.`);
  }
  if (limit > PLAYER_BOARD_LIMIT
    && kingdoms.some((players) => players[players.length - 1].power >= ranked[limit - 1].power)) {
    throw new Error("Cannot verify the requested player ranking: Mightpulse provides only the top 100 players per kingdom.");
  }
  return ranked.slice(0, limit).map(({ id, kingdom, name, power }) => ({ id, kingdom, name, power }));
}

export function formatKingdomRanking(
  kingdoms: KingdomPower[],
  limit: number,
  source: "kingdom" | "top5-alliances" = "kingdom",
): string[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > BRACKET_SIZE) {
    throw new Error(`Kingdom count must be between 1 and ${BRACKET_SIZE}.`);
  }
  return splitMessage([
    `## Kingdom power — ${limit === BRACKET_SIZE ? "Full ranking" : `Top ${limit}`} (2328–2428)`,
    source === "kingdom"
      ? "-# Mightpulse total kingdom power"
      : "-# Combined power of the top 5 alliances in each kingdom",
    ...kingdoms.slice(0, limit).map((kingdom, index) =>
      `**#${index + 1}** Kingdom ${kingdom.kingdom} — ${kingdom.power.toLocaleString("en-US")}`),
  ].join("\n"));
}

export function formatPlayerRanking(players: PlayerPower[]): string[] {
  return splitMessage([
    `## Player power — Top ${players.length} (kingdoms 2328–2428)`,
    "-# Mightpulse Personal Power board",
    ...players.map((player, index) => {
      const name = player.name.replace(/\s+/g, " ").slice(0, 80).replace(/[\\*_~`|[\]()<>:#-]/g, "\\$&");
      return `**#${index + 1}** ${name} (K${player.kingdom}) — ${player.power.toLocaleString("en-US")}`;
    }),
  ].join("\n"));
}

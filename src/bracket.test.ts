import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BRACKET_FIRST,
  BRACKET_LAST,
  fetchKingdomRanking,
  fetchPlayerRanking,
  fetchTopAllianceKingdomRanking,
  formatKingdomRanking,
  formatPlayerRanking,
} from "./bracket.ts";

function kingdomFrom(input: string | URL | Request): number {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const match = /\/kingdoms\/(\d+)/.exec(url);
  assert.ok(match);
  return Number(match[1]);
}

function playerRows(kingdom: number, count = 20) {
  return Array.from({ length: count }, (_, index) => ({
    uid: kingdom * 100 + index,
    kid: kingdom,
    rank: index + 1,
    nick_name: `Player ${kingdom}-${index}`,
    score: kingdom * 100 - index,
    power: 1,
  }));
}

function allianceBoard(kingdom: number) {
  const rows = Array.from({ length: 5 }, (_, index) => ({
    aid: kingdom * 100 + index,
    kid: kingdom,
    rank: index + 1,
    name: `Alliance ${index}`,
    abbr: "TAG",
    score: kingdom * 10 - index,
  }));
  return { kid: kingdom, boards: { "1": { type: 1, captured_at: 1700000000, rows } } };
}

test("kingdom rankings cover the inclusive bracket, sort totals and split the full list", async (t) => {
  let active = 0;
  let maxActive = 0;
  const seen = new Set<number>();
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const kingdom = kingdomFrom(input);
    seen.add(kingdom);
    assert.equal(new Headers(init?.headers).get("User-Agent"), "kingshot-stratforge-bot/1.0");
    assert.ok(init?.signal);
    active++;
    maxActive = Math.max(active, maxActive);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    return Response.json({ ok: true, kid: kingdom, stats_pending: false, power: kingdom * 1000 });
  });
  const ranking = await fetchKingdomRanking();
  assert.equal(seen.size, 101);
  assert.ok(seen.has(BRACKET_FIRST) && seen.has(BRACKET_LAST));
  assert.ok(maxActive <= 5 && maxActive > 1);
  assert.equal(ranking[0].kingdom, BRACKET_LAST);
  assert.equal(ranking.at(-1)?.kingdom, BRACKET_FIRST);
  const all = formatKingdomRanking(ranking, 101);
  assert.ok(all.length > 1);
  assert.ok(all.every((message) => message.length <= 2000));
  assert.match(all.join("\n"), /#101\*\* Kingdom 2328/);
  assert.doesNotMatch(formatKingdomRanking(ranking, 5).join("\n"), /#6\*\*/);
});

test("kingdom ranking displays the requested number with an accurate heading", () => {
  const ranking = Array.from({ length: 101 }, (_, index) => ({
    kingdom: BRACKET_FIRST + index,
    power: 1000 - index,
  }));
  for (const count of [1, 5, 14, 18, 100, 101]) {
    const text = formatKingdomRanking(ranking, count).join("\n");
    assert.match(text, count === 101 ? /Full ranking/ : new RegExp(`Top ${count} `));
    assert.equal((text.match(/\*\*#\d+\*\*/g) ?? []).length, count);
    assert.match(text, new RegExp(`\\*\\*#${count}\\*\\*`));
  }
  for (const invalid of [0, 102, 1.5]) {
    assert.throws(() => formatKingdomRanking(ranking, invalid), /between 1 and 101/);
  }
});

test("top alliance kingdom ranking sums only ranks 1–5 and displays the five highest totals", async (t) => {
  const seen = new Set<number>();
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    assert.match(url, /\/ingame-ranks$/);
    const kingdom = kingdomFrom(input);
    seen.add(kingdom);
    const data = allianceBoard(kingdom);
    data.boards["1"].rows.reverse();
    data.boards["1"].rows.push({
      aid: 0, kid: kingdom, rank: 6, name: "", abbr: "", score: 999999999,
    });
    return Response.json(data);
  });
  const ranking = await fetchTopAllianceKingdomRanking();
  assert.equal(seen.size, 101);
  assert.deepEqual(ranking[0], { kingdom: BRACKET_LAST, power: BRACKET_LAST * 50 - 10 });
  assert.equal(ranking.at(-1)?.kingdom, BRACKET_FIRST);
  const text = formatKingdomRanking(ranking, 5, "top5-alliances").join("\n");
  assert.match(text, /Combined power of the top 5 alliances/);
  assert.equal((text.match(/\*\*#\d+\*\*/g) ?? []).length, 5);
  assert.match(text, new RegExp(`Kingdom ${BRACKET_LAST}`));
  assert.doesNotMatch(text, /\*\*#6\*\*/);
});

test("top alliance kingdom ranking rejects missing top-five ranks", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const kingdom = kingdomFrom(input);
    const data = allianceBoard(kingdom);
    if (kingdom === BRACKET_FIRST) data.boards["1"].rows.pop();
    return Response.json(data);
  });
  await assert.rejects(fetchTopAllianceKingdomRanking(), /incomplete top 5 alliance ranking for kingdom 2328/);
});

test("player rankings use the personal power score and deduplicate migrated players", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const kingdom = kingdomFrom(input);
    const rows = playerRows(kingdom);
    if (kingdom === 2427) {
      rows[0] = { ...rows[0], uid: 242800, score: 999999, nick_name: "Migrated @everyone" };
    }
    return Response.json({ kid: kingdom, boards: { "3": { type: 3, rows } } });
  });
  const ranking = await fetchPlayerRanking();
  assert.equal(ranking.length, 20);
  assert.deepEqual(ranking[0], { id: 242800, kingdom: 2427, name: "Migrated @everyone", power: 999999 });
  assert.equal(ranking.filter((player) => player.id === 242800).length, 1);
  assert.ok(ranking[1].power > 1);
  const messages = formatPlayerRanking(ranking);
  assert.ok(messages.every((message) => message.length <= 2000));
  assert.match(messages.join("\n"), /#20\*\*/);
});

test("player rankings return the requested count and split large results", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const kingdom = kingdomFrom(input);
    const rows = playerRows(kingdom, 100).map((row, index) => ({
      ...row,
      score: kingdom * 100 - index * 10,
    }));
    return Response.json({ kid: kingdom, boards: { "3": { type: 3, rows } } });
  });
  for (const count of [1, 5, 14, 18, 20, 100, 101]) {
    const ranking = await fetchPlayerRanking(count);
    assert.equal(ranking.length, count);
    assert.ok(ranking.every((player, index) => index === 0 || ranking[index - 1].power >= player.power));
    const messages = formatPlayerRanking(ranking);
    const text = messages.join("\n");
    assert.match(text, new RegExp(`Top ${count} `));
    assert.equal((text.match(/\*\*#\d+\*\*/g) ?? []).length, count);
    assert.ok(messages.every((message) => message.length <= 2000));
    if (count === 101) assert.ok(messages.length > 1);
  }
  for (const invalid of [0, 102, 1.5]) {
    await assert.rejects(fetchPlayerRanking(invalid), /between 1 and 101/);
  }
});

test("top 101 fails when a kingdom's unseen players could affect the result", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const kingdom = kingdomFrom(input);
    return Response.json({ kid: kingdom, boards: { "3": { type: 3, rows: playerRows(kingdom, 100) } } });
  });
  await assert.rejects(fetchPlayerRanking(101), /Cannot verify the requested player ranking/);
});

test("an unavailable kingdom fails the ranking rather than omitting it", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const kingdom = kingdomFrom(input);
    if (kingdom === 2330) return new Response(null, { status: 503 });
    return Response.json({ kid: kingdom, stats_pending: false, power: 10 });
  });
  await assert.rejects(fetchKingdomRanking(), /kingdom 2330: HTTP 503/);
});

test("pending kingdom statistics fail rather than ranking an incomplete total", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const kingdom = kingdomFrom(input);
    return Response.json({ kid: kingdom, stats_pending: kingdom === BRACKET_FIRST, power: 10 });
  });
  await assert.rejects(fetchKingdomRanking(), /no valid total power for kingdom 2328/);
});

test("a missing or incomplete personal power board fails the player ranking", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const kingdom = kingdomFrom(input);
    const rows = playerRows(kingdom);
    if (kingdom === BRACKET_FIRST) rows.pop();
    return Response.json({ kid: kingdom, boards: { "3": { type: 3, rows } } });
  });
  await assert.rejects(fetchPlayerRanking(), /fewer than 20 ranked players for kingdom 2328/);
});

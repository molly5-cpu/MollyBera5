#!/usr/bin/env node
// fetch-guild.mjs: pulls guild data from MapleIdle.gg and writes data.json
// Requires Node 18+ (built-in fetch). No dependencies.
//
//   node fetch-guild.mjs --discover   # step 1: find where the data lives
//   node fetch-guild.mjs              # step 2: fetch + write data.json

import fs from "node:fs";

// ---------- CONFIG: edit these ----------
const SERVER = "bera";          // server slug as it appears in the MapleIdle.gg URL
const GUILDS = ["Molly"];   // one or more guild names
const OUT_FILE = "data.json";
const BASE = "https://mapleidle.gg/guild/bera/Molly";
const HEADERS = {
  // Identify yourself so the site owner can contact you. Edit this.
  "User-Agent": "guild-dashboard/1.0 (contact: your-discord-or-email)",
  "Accept": "application/json,text/html;q=0.9",
};
// ----------------------------------------

const guildUrl = (g) => `${BASE}/guild/${SERVER}/${encodeURIComponent(g)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  const type = res.headers.get("content-type") || "";
  return type.includes("json") ? res.json() : res.text();
}

// Pull JSON that's embedded in a page (Next.js, Nuxt, or generic script tags).
function extractEmbeddedJson(html) {
  const found = [];
  const next = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (next) found.push({ source: "__NEXT_DATA__", data: JSON.parse(next[1]) });
  const nuxt = html.match(/window\.__NUXT__\s*=\s*([\s\S]*?);?<\/script>/);
  if (nuxt) found.push({ source: "__NUXT__ (raw text, needs manual parsing)", data: nuxt[1].slice(0, 500) });
  for (const m of html.matchAll(/<script[^>]*type="application\/(?:ld\+)?json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try { found.push({ source: "application/json script", data: JSON.parse(m[1]) }); } catch {}
  }
  return found;
}

// ---------- Discovery mode ----------
async function discover() {
  const url = guildUrl(GUILDS[0]);
  console.log("Fetching", url);
  const html = await get(url);
  console.log(`Got ${html.length} characters of HTML.\n`);

  const embedded = extractEmbeddedJson(html);
  if (embedded.length) {
    for (const e of embedded) {
      console.log("Embedded data found:", e.source);
      console.log(JSON.stringify(e.data, null, 2).slice(0, 1500), "\n...\n");
    }
  } else {
    console.log("No embedded JSON found; the page probably loads data via an API.\n");
  }

  const apiHints = new Set();
  for (const m of html.matchAll(/["'`](\/?(?:api|_next\/data)[^"'`\s]*)["'`]/g)) apiHints.add(m[1]);
  for (const m of html.matchAll(/https?:\/\/[^"'`\s]*api[^"'`\s]*/g)) apiHints.add(m[0]);
  console.log("Possible API paths mentioned in the HTML:");
  console.log(apiHints.size ? [...apiHints].join("\n") : "(none)");

  console.log(`
Next steps if nothing useful appeared above:
  1. Open ${url} in Chrome, press F12, go to Network, filter by Fetch/XHR, reload.
  2. Click the request that returns the member list. Copy its URL.
  3. Paste that URL into fetchGuild() below and adjust normalize() to the JSON shape.`);
}

// ---------- Fetch + normalize ----------
// EDIT THIS once you know the real endpoint (see --discover).
async function fetchGuild(name) {
  // Example shape; replace with the real endpoint you found:
  // return get(`${BASE}/api/guild/${SERVER}/${encodeURIComponent(name)}`);
  const html = await get(guildUrl(name));
  const embedded = extractEmbeddedJson(html);
  if (!embedded.length) {
    throw new Error("No embedded data. Run --discover and set the real API URL in fetchGuild().");
  }
  return embedded[0].data;
}

// EDIT THIS: map whatever the site returns onto this clean shape.
// Field names below are guesses. Rename them after you've seen the real JSON.
function normalize(raw, name) {
  const list = raw.members ?? raw.props?.pageProps?.guild?.members ?? [];
  return {
    name,
    server: SERVER,
    members: list.map((m) => ({
      name: m.name ?? m.characterName,
      class: m.class ?? m.job,
      level: Number(m.level),
      cp: Number(m.combatPower ?? m.cp),   // keep as a raw number
      rank: m.rank ?? m.role ?? "Member",
      // per-content best scores, if the site provides them:
      scores: m.scores ?? {},              // e.g. { conquest: {score, cp, date}, ... }
    })),
  };
}

// ---------- Derived stats ----------
const median = (a) => {
  const s = [...a].sort((x, y) => x - y), i = Math.floor(s.length / 2);
  return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
};
const countBy = (arr, key) =>
  Object.entries(arr.reduce((o, x) => ((o[x[key]] = (o[x[key]] || 0) + 1), o), {}))
    .sort((a, b) => b[1] - a[1]);

function summarize(guild, previous) {
  const ms = guild.members.sort((a, b) => b.cp - a.cp);
  const prev = Object.fromEntries((previous?.members ?? []).map((m) => [m.name, m.cp]));
  ms.forEach((m) => (m.change = m.name in prev ? m.cp - prev[m.name] : 0));
  const cps = ms.map((m) => m.cp);
  return {
    ...guild,
    members: ms,
    stats: {
      count: ms.length,
      totalCP: cps.reduce((a, b) => a + b, 0),
      avgCP: cps.reduce((a, b) => a + b, 0) / (ms.length || 1),
      medianCP: median(cps),
      avgLevel: ms.reduce((a, m) => a + m.level, 0) / (ms.length || 1),
      classes: countBy(ms, "class"),
      ranks: countBy(ms, "rank"),
    },
  };
}

// Game-style CP formatter for the front end, e.g. 838224000000000000 -> "838AA 224T".
// ASSUMPTION: T = 1e12, AA = 1e15, AB = 1e18, ... each step is x1000. Verify against the site.
export function formatCP(n) {
  const units = [["AB", 1e18], ["AA", 1e15], ["T", 1e12], ["B", 1e9], ["M", 1e6], ["K", 1e3]];
  const parts = [];
  for (const [label, size] of units) {
    const q = Math.floor(n / size);
    if (q > 0 && parts.length < 2) { parts.push(`${q}${label}`); n -= q * size; }
  }
  return parts.join(" ") || "0";
}

// ---------- Main ----------
async function main() {
  if (process.argv.includes("--discover")) return discover();

  const previous = fs.existsSync(OUT_FILE) ? JSON.parse(fs.readFileSync(OUT_FILE, "utf8")) : null;
  const guilds = [];
  for (const name of GUILDS) {
    const prevGuild = previous?.guilds?.find((g) => g.name === name);
    guilds.push(summarize(normalize(await fetchGuild(name), name), prevGuild));
    await sleep(2000); // be polite between requests
  }
  const out = { updated: new Date().toISOString().slice(0, 10), source: BASE, guilds };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
  console.log(`Wrote ${OUT_FILE}: ${guilds.map((g) => `${g.name} (${g.members.length})`).join(", ")}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });

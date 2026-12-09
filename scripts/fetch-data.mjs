#!/usr/bin/env node
/**
 * Fetches GitHub data for the account named in config.json and writes it to
 * data/*.json. Run by .github/workflows/atlas.yml on a schedule, or locally:
 *
 *   GITHUB_TOKEN=$(gh auth token) node scripts/fetch-data.mjs
 *
 * No dependencies — Node 20+ (global fetch).
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "data");
const API = "https://api.github.com";

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
const headers = {
  Accept: "application/vnd.github+json",
  "User-Agent": "github-atlas-data",
  "X-GitHub-Api-Version": "2022-11-28"
};
if (token) headers.Authorization = `Bearer ${token}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(endpoint, attempt = 1) {
  const res = await fetch(API + endpoint, { headers });

  if (res.status === 404) {
    throw new Error(`404 ${endpoint} — is "user" in config.json spelled correctly?`);
  }
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const reset = Number(res.headers.get("x-ratelimit-reset") || 0);
    if (attempt <= 2 && remaining !== "0") {
      await sleep(1500 * attempt);
      return api(endpoint, attempt + 1);
    }
    const when = reset ? new Date(reset * 1000).toISOString() : "unknown";
    throw new Error(`rate limited (remaining=${remaining ?? "?"}, resets ${when}) on ${endpoint}`);
  }
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText} on ${endpoint}`);
  }
  return res.json();
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  await writeFile(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

async function main() {
  const config = {
    user: "",
    historyLimit: 250,
    excludeRepos: [],
    ...(await readJson(path.join(ROOT, "config.json"), {}))
  };
  if (!config.user) fail("config.json is missing a \"user\" field.");

  const user = String(config.user);
  console.log(`→ ${user}${token ? " (authenticated)" : " (anonymous, 60 req/h)"}`);

  const profile = await api(`/users/${encodeURIComponent(user)}`);

  // ---- repositories (paginated) ----
  const raw = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await api(
      `/users/${encodeURIComponent(user)}/repos?per_page=100&sort=pushed&type=owner&page=${page}`
    );
    raw.push(...batch);
    if (batch.length < 100) break;
  }
  if (!raw.length) fail(`${user} has no public repositories to report.`);

  // Repos to leave out of the dashboard. The repo that *hosts* the dashboard
  // belongs here: every data commit bumps its own pushedAt, which would
  // otherwise make the next run look like news and commit forever.
  const excluded = new Set(
    (Array.isArray(config.excludeRepos) ? config.excludeRepos : []).map((name) =>
      String(name).toLowerCase()
    )
  );
  const selected = raw.filter((r) => !excluded.has(r.name.toLowerCase()));
  const skipped = raw.length - selected.length;
  if (!selected.length) fail("Every repository was excluded by config.json.");
  if (skipped) console.log(`  · skipping ${skipped} excluded repo${skipped === 1 ? "" : "s"}`);

  // ---- languages per repo (4 at a time, failures are non-fatal) ----
  const languages = {};
  let cursor = 0;
  let broken = 0;
  const worker = async () => {
    while (cursor < selected.length) {
      const repo = selected[cursor++];
      try {
        const map = await api(
          `/repos/${encodeURIComponent(user)}/${encodeURIComponent(repo.name)}/languages`
        );
        // The API's key order is not stable; sort by bytes so repeat runs
        // produce byte-identical files (and therefore empty diffs).
        languages[repo.name] = Object.fromEntries(
          Object.entries(map).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        );
      } catch (err) {
        broken++;
        console.warn(`  ! languages for ${repo.name}: ${err.message}`);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);

  // ---- normalise + sort for stable diffs ----
  const repos = selected
    .map((r) => ({
      name: r.name,
      description: r.description || "",
      language: r.language || null,
      stars: r.stargazers_count ?? 0,
      forks: r.forks_count ?? 0,
      size: r.size ?? 0,
      pushedAt: r.pushed_at,
      createdAt: r.created_at,
      fork: Boolean(r.fork),
      archived: Boolean(r.archived),
      topics: Array.isArray(r.topics) ? r.topics : [],
      license: r.license?.spdx_id ?? null,
      url: r.html_url
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // ---- star history: append only when something actually changes ----
  const historyFile = path.join(DATA_DIR, "history.json");
  const previous = await readJson(historyFile, { snapshots: [] });
  const snapshots = Array.isArray(previous.snapshots) ? previous.snapshots : [];

  const stars = Object.fromEntries(repos.map((r) => [r.name, r.stars]));
  const last = snapshots.at(-1);
  const unchanged =
    last &&
    last.stars &&
    Object.keys(stars).length === Object.keys(last.stars).length &&
    Object.entries(stars).every(([name, count]) => last.stars[name] === count);

  if (!unchanged) {
    snapshots.push({ t: new Date().toISOString(), stars });
  }

  const limit = Math.max(2, Number(config.historyLimit) || 250);
  if (snapshots.length > limit) snapshots.splice(0, snapshots.length - limit);

  // ---- aggregate metadata ----
  const bytesByLanguage = {};
  for (const map of Object.values(languages)) {
    for (const [lang, bytes] of Object.entries(map)) {
      if (!bytes) continue;
      bytesByLanguage[lang] = (bytesByLanguage[lang] || 0) + bytes;
    }
  }

  await mkdir(DATA_DIR, { recursive: true });

  // Workers fill `languages` in completion order; re-key by the (sorted) repo
  // list so repeat runs are byte-identical.
  const orderedLanguages = {};
  for (const repo of repos) {
    if (languages[repo.name]) orderedLanguages[repo.name] = languages[repo.name];
  }

  const output = {
    "profile.json": {
      login: profile.login,
      name: profile.name,
      avatar_url: profile.avatar_url,
      bio: profile.bio,
      html_url: profile.html_url,
      public_repos: profile.public_repos,
      followers: profile.followers,
      following: profile.following,
      created_at: profile.created_at
    },
    "repos.json": repos,
    "languages.json": orderedLanguages,
    "history.json": { snapshots }
  };

  // Everything above is deterministic (sorted repos, sorted language maps,
  // history appended only on change), so a byte comparison tells us whether
  // this run found anything new. A run with no news must not dirty the
  // working tree — otherwise the scheduled workflow commits its own
  // timestamp every six hours and the history becomes noise.
  const before = {};
  for (const name of Object.keys(output)) {
    before[name] = await readJson(path.join(DATA_DIR, name), null);
  }
  const changed = Object.keys(output).some(
    (name) => JSON.stringify(before[name]) !== JSON.stringify(output[name])
  );

  const metaFile = path.join(DATA_DIR, "meta.json");
  const previousMeta = await readJson(metaFile, {});
  const meta = {
    // "When did the numbers last move" rather than "when did the cron last
    // fire" — the page labels it as such.
    generatedAt:
      !changed && previousMeta.generatedAt
        ? previousMeta.generatedAt
        : new Date().toISOString(),
    user: profile.login,
    source: "github-actions",
    repoCount: repos.length,
    totalStars: repos.reduce((sum, r) => sum + r.stars, 0),
    totalForks: repos.reduce((sum, r) => sum + r.forks, 0),
    totalBytes: Object.values(bytesByLanguage).reduce((a, b) => a + b, 0),
    languageCount: Object.keys(bytesByLanguage).length,
    snapshotCount: snapshots.length
  };

  for (const [name, value] of Object.entries(output)) {
    await writeJson(path.join(DATA_DIR, name), value);
  }
  await writeJson(metaFile, meta);

  console.log(
    `✓ ${repos.length} repos · ${meta.languageCount} languages · ${snapshots.length} snapshots` +
      (changed ? " · updated" : " · no change") +
      (broken ? ` · ${broken} language lookups failed` : "")
  );
}

main().catch((err) => fail(err.message));

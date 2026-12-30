import { execFileSync } from "node:child_process";
import { access, cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";

const repo = process.env.GITHUB_REPOSITORY || "conscherry/status";
const token = process.env.GITHUB_TOKEN || process.env.GH_PAT;
const host = process.env.STATUS_HOST || "status.conscherry.com";
const out = "dist";

await rm(out, { recursive: true, force: true });
await cp("web", out, { recursive: true });
await cp("assets/logo.png", `${out}/logo.png`);
await mkdir(`${out}/data`, { recursive: true });

await cp("history/summary.json", `${out}/data/summary.json`);
const summary = JSON.parse(await readFile("history/summary.json", "utf8"));
const slugByName = Object.fromEntries(summary.map((s) => [s.name, s.slug]));

const meta = {};
for (const file of await readdir("history")) {
  if (!file.endsWith(".yml")) continue;
  const text = await readFile(`history/${file}`, "utf8");
  const start = /^startTime:\s*(.+)$/m.exec(text);
  if (start) {
    const code = /^code:\s*(\d+)/m.exec(text);
    const status = /^status:\s*(\w+)/m.exec(text);
    const updated = /^lastUpdated:\s*(.+)$/m.exec(text);
    meta[file.replace(/\.yml$/, "")] = {
      startTime: start[1].trim(),
      code: code ? Number(code[1]) : null,
      status: status ? status[1] : null,
      lastUpdated: updated ? updated[1].trim() : null,
    };
  }
}
await writeFile(`${out}/data/meta.json`, JSON.stringify(meta));

function parseSites(yml) {
  const sites = [];
  let inSites = false;
  let current = null;
  for (const line of yml.split(/\r?\n/)) {
    if (/^sites:\s*$/.test(line)) {
      inSites = true;
      continue;
    }
    if (inSites && /^\S/.test(line)) break;
    if (!inSites) continue;
    const item = /^\s{2}-\s+name:\s*(.+?)\s*$/.exec(line);
    if (item) {
      current = { name: item[1].replace(/^["']|["']$/g, "") };
      sites.push(current);
      continue;
    }
    const prop = /^\s{4}([\w]+):\s*(.*?)\s*$/.exec(line);
    if (prop && current) current[prop[1]] = prop[2].replace(/^["']|["']$/g, "");
  }
  return sites;
}

const config = {};
const rcIcons = {};
for (const site of parseSites(await readFile(".upptimerc.yml", "utf8"))) {
  const slug = site.slug || slugByName[site.name];
  if (!slug) continue;
  config[slug] = {
    name: site.name,
    maxResponseTime: site.maxResponseTime ? Number(site.maxResponseTime) : null,
    location: site.type === "globalping" ? site.location || "world" : null,
  };
  if (site.icon) rcIcons[slug] = site.icon;
}

// web/services.json: optional per-service details. A service only gets a visit link if it
// has a "url" here, so private services stay unlinked. Keys are service names or slugs.
let services = {};
try {
  services = JSON.parse(await readFile("web/services.json", "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") console.warn(`::warning file=web/services.json::${error.message}`);
}
await rm(`${out}/services.json`, { force: true });

const byKey = new Map();
for (const s of summary) {
  byKey.set(s.name, s.slug);
  byKey.set(s.slug, s.slug);
}
const iconSources = { ...rcIcons };
for (const [key, entry] of Object.entries(services)) {
  const slug = byKey.get(key);
  if (!slug || !config[slug]) {
    console.warn(`::warning file=web/services.json::"${key}" does not match any monitored service`);
    continue;
  }
  if (entry.title) config[slug].title = String(entry.title);
  if (entry.description) config[slug].description = String(entry.description);
  if (entry.url) {
    let ok = false;
    try {
      ok = new URL(entry.url).protocol === "https:";
    } catch {}
    if (ok) {
      config[slug].url = entry.url;
      config[slug].label = entry.label ? String(entry.label) : "Visit";
    } else console.warn(`::warning file=web/services.json::"${key}" url must be a valid https link and was ignored`);
  }
  if (entry.icon) iconSources[slug] = entry.icon;
}

// Icons are copied into the site so they still show when conscherry.com is down.
let sharp = null;
try {
  sharp = (await import("sharp")).default;
} catch {}
const iconTypes = { "image/png": "png", "image/webp": "webp", "image/jpeg": "jpg", "image/gif": "gif", "image/svg+xml": "svg" };
await mkdir(`${out}/icons`, { recursive: true });
await Promise.all(
  Object.entries(iconSources).map(async ([slug, source]) => {
    try {
      // "icons/name.png" is a ready-made square image in web/icons, already copied with the rest of the site.
      if (/^icons\/[\w.-]+$/.test(source)) {
        await access(`${out}/${source}`);
        config[slug].icon = source;
        config[slug].tile = true;
        return;
      }
      const url = new URL(source);
      if (url.protocol !== "https:") throw new Error("not https");
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      let ext = iconTypes[(res.headers.get("content-type") || "").split(";")[0].trim()];
      if (!ext) throw new Error("not a supported image type");
      let buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 8 * 1024 * 1024) throw new Error("file is larger than 8 MB");
      if (sharp && ext !== "svg" && ext !== "gif") {
        try {
          buf = await sharp(buf).resize(96, 96, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
          ext = "png";
        } catch {}
      }
      await writeFile(`${out}/icons/${slug}.${ext}`, buf);
      config[slug].icon = `icons/${slug}.${ext}`;
    } catch (error) {
      const remote = /^https:/.test(source);
      console.warn(`::warning::Icon for "${config[slug].name}" could not be copied (${error.message})${remote ? `; linking to ${source} instead` : ""}`);
      if (remote) config[slug].icon = source;
    }
  }),
);
await writeFile(`${out}/data/config.json`, JSON.stringify(config));

try {
  const groups = JSON.parse(await readFile("web/groups.json", "utf8"));
  const parents = new Map(summary.filter((s) => !/ \([^)]+\)$/.test(s.name) || !summary.some((p) => p.name === s.name.replace(/ \([^)]+\)$/, ""))).map((s) => [s.name, s]));
  const listed = new Set();
  for (const group of groups) {
    for (const key of group.services || []) {
      const hit = [...parents.values()].find((s) => s.name === key || s.slug === key);
      if (!hit) console.warn(`::warning file=web/groups.json::"${key}" in "${group.name}" does not match any monitored service`);
      else if (listed.has(hit.slug)) console.warn(`::warning file=web/groups.json::"${hit.name}" is listed in more than one group`);
      else listed.add(hit.slug);
    }
  }
  for (const s of parents.values()) {
    if (!listed.has(s.slug)) console.warn(`::warning file=web/groups.json::"${s.name}" is not in any group and will show under Other`);
  }
} catch (error) {
  console.warn(`::warning::groups.json check skipped: ${error.message}`);
}

function commitLog(slug) {
  try {
    return execFileSync("git", ["log", "--since=90 days ago", "--format=%ct%x09%s", "--", `history/${slug}.yml`], {
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
    })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

function average(values) {
  return values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
}

function bucket(points, size) {
  const map = new Map();
  for (const [t, v] of points) {
    const key = Math.floor(t / size) * size;
    if (!map.has(key)) map.set(key, []);
    if (v != null) map.get(key).push(v);
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([t, vals]) => [t, average(vals)]);
}

const nowSec = Math.floor(Date.now() / 1000);
const sites = {};
for (const site of summary) {
  const points = commitLog(site.slug)
    .map((line) => {
      const [ts, subject] = line.split("\t");
      const m = /\(\s*\d+ in (\d+) ms\)/.exec(subject || "");
      if (!m) return null;
      return [Number(ts), /is down/.test(subject) ? null : Number(m[1])];
    })
    .filter(Boolean)
    .sort((a, b) => a[0] - b[0]);
  const lastPoint = points[points.length - 1];
  sites[site.slug] = {
    last: lastPoint ? { t: lastPoint[0], ms: lastPoint[1], down: lastPoint[1] == null } : null,
    h24: points.filter(([t]) => t >= nowSec - 86400),
    d7: bucket(points.filter(([t]) => t >= nowSec - 7 * 86400), 3600),
    d90: bucket(points, 86400),
  };
}
await writeFile(`${out}/data/response.json`, JSON.stringify({ generated: new Date().toISOString(), sites }));

async function gh(path) {
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

// When the monitor last ran, for visitors who have used up GitHub's request limit.
try {
  const { workflow_runs: runs } = await gh("/actions/workflows/uptime.yml/runs?per_page=1&status=success");
  await writeFile(`${out}/data/checks.json`, JSON.stringify({ lastCheck: runs[0]?.updated_at || null }));
} catch (error) {
  console.warn(`Last check time skipped: ${error.message}`);
}

let incidents = [];
try {
  const issues = (await gh("/issues?state=all&per_page=100&sort=created&direction=desc")).filter((i) => !i.pull_request);
  incidents = await Promise.all(
    issues.map(async (issue) => {
      const labels = issue.labels.map((l) => l.name);
      const isMaintenance = labels.includes("maintenance");
      let comments = [];
      if (issue.comments > 0 && issue.state === "closed") {
        comments = (await gh(`/issues/${issue.number}/comments?per_page=100`)).map((c) => ({
          user: { login: c.user?.login, type: c.user?.type },
          body: c.body,
          created_at: c.created_at,
        }));
      }
      return {
        number: issue.number,
        title: issue.title,
        state: issue.state,
        labels: labels.map((name) => ({ name })),
        created_at: issue.created_at,
        closed_at: issue.closed_at,
        html_url: issue.html_url,
        comments_url: issue.comments_url,
        comments: issue.comments,
        body: isMaintenance || labels.includes("status") ? issue.body || "" : "",
        snapshot_comments: issue.state === "closed" ? comments : null,
      };
    }),
  );
} catch (error) {
  console.warn(`Incident snapshot skipped: ${error.message}`);
}
await writeFile(`${out}/data/incidents.json`, JSON.stringify(incidents));

function icsDate(d) {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function icsEscape(s) {
  return String(s || "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

const events = incidents
  .filter((i) => i.labels.some((l) => l.name === "maintenance"))
  .map((i) => {
    const s = /start:\s*(\S+)/i.exec(i.body || "");
    const e = /end:\s*(\S+)/i.exec(i.body || "");
    const start = new Date(s ? s[1] : i.created_at);
    if (Number.isNaN(start.getTime())) return null;
    let end = e ? new Date(e[1]) : new Date(start.getTime() + 3600000);
    if (Number.isNaN(end.getTime())) end = new Date(start.getTime() + 3600000);
    const description = (i.body || "").replace(/<!--[\s\S]*?-->/g, "").trim();
    return [
      "BEGIN:VEVENT",
      `UID:maintenance-${i.number}@${host}`,
      `DTSTAMP:${icsDate(new Date())}`,
      `DTSTART:${icsDate(start)}`,
      `DTEND:${icsDate(end)}`,
      `SUMMARY:${icsEscape(i.title.replace(/^[^\p{L}\p{N}]+/u, ""))}`,
      `DESCRIPTION:${icsEscape(description)}`,
      `URL:${i.html_url}`,
      "END:VEVENT",
    ].join("\r\n");
  })
  .filter(Boolean);

function fold(line) {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 74) return line;
  const parts = [];
  let cur = "";
  let size = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (size + n > (parts.length ? 73 : 74)) {
      parts.push(cur);
      cur = "";
      size = 0;
    }
    cur += ch;
    size += n;
  }
  parts.push(cur);
  return parts.join("\r\n ");
}

const calendar = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Conscherry//Status//EN",
  "CALSCALE:GREGORIAN",
  "METHOD:PUBLISH",
  "X-WR-CALNAME:Conscherry maintenance",
  "X-WR-CALDESC:Planned maintenance for Conscherry services",
  "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
  "X-PUBLISHED-TTL:PT1H",
  ...events.flatMap((e) => e.split("\r\n")),
  "END:VCALENDAR",
]
  .map(fold)
  .join("\r\n");

await writeFile(`${out}/data/maintenance.ics`, calendar + "\r\n");

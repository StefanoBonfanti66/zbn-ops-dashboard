import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const REPO = process.env.AUDIT_REPO || "StefanoBonfanti66/opencode-config";
const WORKFLOW = process.env.AUDIT_WORKFLOW || "zbn-audit.yml";
const ARTIFACT = "zbn-audit-report";
const OUT = path.join(root, "app", "data", "audit-status.json");

function gh(args, { allowFail = false } = {}) {
  try {
    return execFileSync("gh", args, {
      encoding: "utf8",
      env: process.env,
      maxBuffer: 20 * 1024 * 1024,
    }).trim();
  } catch (err) {
    const msg = (err.stderr || err.message || "").toString().trim();
    if (allowFail) {
      console.warn(`  gh ${args.slice(0, 2).join(" ")} fallito: ${msg.split("\n")[0]}`);
      return null;
    }
    throw err;
  }
}

function findFile(dir, matcher) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      const nested = findFile(full, matcher);
      if (nested) return nested;
    } else if (matcher(name)) {
      return full;
    }
  }
  return null;
}

function countFlags(markdown) {
  const lines = markdown.match(/^.*\*\*Severità:\*\*.*$/gm) || [];
  return {
    total: lines.length,
    critical: lines.filter((l) => /Critical/i.test(l)).length,
    high: lines.filter((l) => /\bHigh\b/i.test(l)).length,
    medium: lines.filter((l) => /Medium/i.test(l)).length,
  };
}

function parseReport(markdown) {
  const match = markdown.match(/ZBN-STATUS:\s*(SOLIDO|PARZIALE|FRAGILE)/);
  return { verdict: match ? match[1] : "UNKNOWN", flags: countFlags(markdown) };
}

function readStatusFromArtifact(dir) {
  const jsonPath = findFile(dir, (name) => name === "audit-status.json");
  if (jsonPath) {
    try {
      return JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    } catch (err) {
      console.warn(`  audit-status.json non leggibile: ${err.message}`);
    }
  }
  const reportPath = findFile(dir, (name) => /^audit-report.*\.md$/.test(name));
  if (reportPath) {
    return parseReport(fs.readFileSync(reportPath, "utf8"));
  }
  return null;
}

function writeStatus(data) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(data, null, 2) + "\n");
  console.log(`audit-status.json: ${data.verdict}${data.note ? ` (${data.note})` : ""}`);
}

function main() {
  const fetchedAt = new Date().toISOString();
  const base = { repo: REPO, fetched_at: fetchedAt };

  const raw = gh(
    [
      "run", "list",
      "--repo", REPO,
      "--workflow", WORKFLOW,
      "--limit", "1",
      "--json", "databaseId,status,conclusion,createdAt,updatedAt,url,event,headSha,displayTitle",
    ],
    { allowFail: true }
  );

  if (!raw) {
    writeStatus({ ...base, verdict: "UNKNOWN", gate: "unknown", note: "gh non disponibile o non autenticato" });
    return;
  }

  const runs = JSON.parse(raw);
  if (!runs.length) {
    writeStatus({ ...base, verdict: "UNKNOWN", gate: "unknown", note: "nessuna run trovata" });
    return;
  }

  const run = runs[0];
  const baseRun = {
    ...base,
    run_id: String(run.databaseId),
    run_url: run.url,
    event: run.event,
    head_sha: run.headSha,
    run_status: run.status,
    run_conclusion: run.conclusion,
    run_created_at: run.createdAt,
    run_updated_at: run.updatedAt,
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zbn-audit-"));
  let status = null;
  try {
    const downloaded = gh(
      ["run", "download", String(run.databaseId), "--repo", REPO, "-n", ARTIFACT, "-D", dir],
      { allowFail: true }
    );
    if (downloaded !== null) {
      status = readStatusFromArtifact(dir);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  if (!status) {
    writeStatus({
      ...baseRun,
      verdict: "UNKNOWN",
      gate: run.conclusion === "success" ? "pass" : "fail",
      note: "artifact audit non disponibile (scaduto o non caricato)",
      flags: { total: 0, critical: 0, high: 0, medium: 0 },
    });
    return;
  }

  writeStatus({
    ...baseRun,
    verdict: status.verdict || "UNKNOWN",
    gate: status.gate || (run.conclusion === "success" ? "pass" : "fail"),
    generated_at: status.generated_at || run.updatedAt,
    flags: status.flags || { total: 0, critical: 0, high: 0, medium: 0 },
  });
}

main();

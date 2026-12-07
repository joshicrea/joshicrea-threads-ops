// Windows で固まった本体を起こし直す役（見張り役 watchdog.js から呼ばれる。利用者が直接使うものではない）。
// 実行環境: Windows（Node.js 20以上）。
// 2026-12-07 の実例: 本体が待ち受けたまま応答しなくなり、5分ごとの起動(start-hidden.vbs)は「待ち受けがある=生きている」として何もしなかった。
// やること: ①data/server.pid の番号が、そのポートを本当に待ち受けているか確かめる ②一致したときだけその本体を止める
//          ③ポートが空くのを待つ ④本体を画面なしで起動し直す。
// やらないこと: server.pid が無い・番号がポートの持ち主と違うときは何も止めない（別のプログラムを止めない）。本文や認証情報は扱わない。
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, appendFileSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function fromEnvFile(name) {
  try {
    for (const line of readFileSync(join(here, "threads-ops.env"), "utf8").replace(/^﻿/, "").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && !line.trim().startsWith("#") && m[1] === name) return m[2].replace(/^"(.*)"$/, "$1");
    }
  } catch { /* 設定ファイルが無ければ既定値 */ }
  return "";
}

// netstat -ano の出力から、指定ポートを LISTENING している番号を全部返す（IPv4・IPv6 どちらも）
export function listeningPids(netstatText, port) {
  const pids = new Set();
  for (const line of String(netstatText).split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || !/^TCP$/i.test(cols[0]) || !/LISTEN/i.test(cols[3])) continue;
    if (!cols[1].endsWith(`:${port}`)) continue;
    const pid = Number(cols[4]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

// 止めてよいかの判定。server.pid の番号がポートの持ち主のときだけ止める
export function decideKill(pidFileText, listening) {
  const pid = Number(String(pidFileText || "").trim());
  if (!Number.isInteger(pid) || pid <= 0) return { kill: false, reason: "no-pid-file" };
  if (listening.length === 0) return { kill: false, reason: "not-listening", pid };
  if (!listening.includes(pid)) return { kill: false, reason: "port-owned-by-other", pid };
  return { kill: true, pid };
}

function netstat() {
  try { return execFileSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true, timeout: 20_000 }); } catch { return ""; }
}

async function main() {
  const dataDir = process.env.THREADS_DATA_DIR || fromEnvFile("THREADS_DATA_DIR") || join(homedir(), ".claude", "threads-ops", "data");
  const port = Number(process.env.PORT || fromEnvFile("PORT")) || 4173;
  const log = (entry) => {
    try { mkdirSync(dataDir, { recursive: true }); appendFileSync(join(dataDir, "watchdog.log"), JSON.stringify({ at: new Date().toISOString(), by: "restart-win", ...entry }) + "\n", "utf8"); } catch { /* 記録できなくても続ける */ }
  };
  let pidText = "";
  try { pidText = readFileSync(join(dataDir, "server.pid"), "utf8"); } catch { /* 無い */ }
  const listening = listeningPids(netstat(), port);
  const d = decideKill(pidText, listening);
  if (d.reason === "port-owned-by-other" || (d.reason === "no-pid-file" && listening.length > 0)) {
    // 待ち受けている持ち主が本体だと確かめられない。止めると別のプログラムを壊すので、記録だけして終わる
    log({ action: "skip", reason: d.reason || "no-pid-file", port });
    return;
  }
  if (d.kill) {
    try { execFileSync("taskkill", ["/PID", String(d.pid), "/T", "/F"], { windowsHide: true, timeout: 20_000, stdio: "ignore" }); } catch { /* 既に終わっている */ }
    for (let i = 0; i < 20 && listeningPids(netstat(), port).length > 0; i++) await new Promise((r) => setTimeout(r, 500));
    log({ action: "killed", pid: d.pid, port });
  }
  if (listeningPids(netstat(), port).length > 0) { log({ action: "skip", reason: "port-still-busy", port }); return; }
  const out = openSync(join(dataDir, "autostart.log"), "a");
  const child = spawn(process.execPath, [join(here, "start.js")], { cwd: here, detached: true, windowsHide: true, stdio: ["ignore", out, out], env: { ...process.env, THREADS_NO_BROWSER: "1" } });
  child.unref();
  log({ action: "started", port });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => { process.exitCode = 1; });
}

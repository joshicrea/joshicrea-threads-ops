// 起動用（起動.cmd / 自動起動 / プラグインから呼ばれる）: サーバーを起動し、ブラウザで画面を開く。
// 実行環境: Windows / macOS / Linux（ブラウザ起動コマンドだけOSで分岐）
// 同じフォルダに threads-ops.env（KEY=VALUE・1行1件）があれば、未設定の環境変数だけそこから補う。
// プラグイン配布ではデータの置き場所（THREADS_DATA_DIR）をここで渡す。
import { exec } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, existsSync, unlinkSync, readdirSync, rmSync, cpSync, writeFileSync } from "node:fs";
import { setPriority, constants as osConstants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

// 接続の1回の打ち切りを既定の 250ms から延ばす(理由は server.js の同じ1行)
net.setDefaultAutoSelectFamilyAttemptTimeout?.(5000);

// タスクスケジューラ経由の起動は低優先度（BelowNormal）を引き継ぎ、PCが忙しいと画面が10秒超かかった（2026-10-18）。通常に戻す。
// 上げられない環境（権限など）では今の優先度のまま動かす。
try { setPriority(0, osConstants.priority.PRIORITY_NORMAL); } catch { /* 優先度を変えられなくても起動は続ける */ }

const here = dirname(fileURLToPath(import.meta.url));
const envFile = join(here, "threads-ops.env");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    if (process.env[m[1]] === undefined || process.env[m[1]] === "") process.env[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
}

// データ置き場の検査（2026-10-10: THREADS_DATA_DIR が「アプリのフォルダ\」で渡され、空のデータのまま 5173/6173 が正常起動したように見えた）。
// 末尾の区切り文字は外し（resolve）、アプリのフォルダそのものを指していたら起動しない。
if (process.env.THREADS_DATA_DIR) process.env.THREADS_DATA_DIR = resolve(process.env.THREADS_DATA_DIR);
if (process.env.THREADS_DATA_DIR && resolve(process.env.THREADS_DATA_DIR).toLowerCase() === resolve(here).toLowerCase()) {
  console.error(`THREADS_DATA_DIR がアプリのフォルダを指しているため起動しません: ${process.env.THREADS_DATA_DIR}`);
  console.error("data-<アカウント名> のようなデータ用のフォルダを指定してください。");
  process.exit(2);
}

// 2026-12-15 N-9(3): データ置き場の指定が無いまま起動すると、12-12 で止まった古い app\data を読んでしまう。
// この PC の本体のデータは %LOCALAPPDATA%\threads-ops\data にある。指定が無いのにそれが在るときは、古いデータで動かさず止める。
// （%LOCALAPPDATA%\threads-ops が無い他の PC の標準配置では何も起きない）
if (!process.env.THREADS_DATA_DIR && process.env.LOCALAPPDATA && existsSync(join(process.env.LOCALAPPDATA, "threads-ops", "data", "db.json"))) {
  console.error(`THREADS_DATA_DIR が未指定のため起動しません（古い ${join(here, "data")} を読むのを防ぐため）。正しい置き場: ${join(process.env.LOCALAPPDATA, "threads-ops", "data")}`);
  process.exit(2);
}

// 自動更新の立て直し(12-08 破壊レポート2 致命傷1)。見張り役(updater.js の写し)が入れ替えの途中で電源・再起動ごと止まると、
// 本体のフォルダが新旧混ざったまま残る。起動のたびにここで見て、控え(data/update-prev)から前の版に戻す。
// このファイルは導入処理が最後に写すので、途中で止まっても前の版の start.js(この処理を持つ)が残る。ほかのファイルを読み込まずに動く。
// 戻り値: "none"(何もしない) / "busy"(見張り役が戻している最中。本体を起こさない) / "restored"(戻した)
function recoverInterruptedUpdate({ afterFailure = false } = {}) {
  const dataDir0 = process.env.THREADS_DATA_DIR || join(here, "data");
  const stateFile = join(dataDir0, "update-state.json");
  let st;
  try { st = JSON.parse(readFileSync(stateFile, "utf8")); } catch { return "none"; }
  const g = st.guard;
  if (!st.pending || !g || g.phase === "ok" || g.phase === "done") return "none";
  // 見張り役が生きているか。番号は別のプロセスに使い回されるので、段の記録から45分(見張り役の1段の最長より長い)を過ぎていたら居ないとみなす(12-08 破壊レポート3 致命傷1)
  let alive = false;
  const fresh = Date.now() - (Date.parse(g.at || "") || 0) < 45 * 60 * 1000;
  if (fresh) { try { process.kill(g.pid, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; } }
  // 見張り役が生きている間は任せる。起こさないのは戻している最中(restore)だけ。写している段(install)では導入処理自身がこの start.js で新しい版を起こすので止めない
  // (12-08 通し試験: install でも止めていたため、導入処理の起動確認が失敗し、正しい版まで巻き戻した)
  if (alive) return g.phase === "restore" ? "busy" : "none";
  // 見張り役が居ない。控えを作る途中なら導入処理はまだ走っておらず本体は無傷なので、戻さずに記録だけ片付けて起動する(破壊レポート3 致命傷2)
  if (g.phase === "backup") {
    const target = st.pending.target;
    st.attempts = st.attempts || {};
    st.attempts[target] = (st.attempts[target] || 0) + 1;
    st.last = { result: "failed", to: target, reason: "入れ替え前の控えを作る途中で止まっていました(本体は入れ替えていません)", at: new Date().toISOString() };
    st.retryAfter = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    delete st.pending;
    st.guard = { ...g, phase: "done" };
    try { writeFileSync(stateFile, JSON.stringify(st, null, 2)); } catch { /* 記録できなくても今の本体で起動する */ }
    return "none";
  }
  // 写している途中・戻している途中なら必ず戻す。新しい版を待つ途中なら、起動に失敗したときだけ戻す
  if (g.phase === "wait" && !afterFailure) return "none";
  const backup = join(dataDir0, "update-prev");
  if (!existsSync(join(backup, "server.js"))) return "none";
  try {
    for (const name of readdirSync(backup)) {
      rmSync(join(here, name), { recursive: true, force: true });
      cpSync(join(backup, name), join(here, name), { recursive: true, force: true });
    }
    const reg = join(dataDir0, "update-prev-registry.json");
    if (existsSync(reg)) { const r = JSON.parse(readFileSync(reg, "utf8")); if (r.file && typeof r.text === "string") writeFileSync(r.file, r.text); }
  } catch (e) {
    appendFileSync(join(dataDir0, "server-error.log"), `[${new Date().toISOString()}] 自動更新の立て直しで控えから戻せませんでした: ${e.message}\n`);
    return "none";
  }
  const target = st.pending.target, from = st.pending.from;
  st.attempts = st.attempts || {};
  st.attempts[target] = (st.attempts[target] || 0) + 1;
  st.last = { result: "failed", to: target, reason: `入れ替えの途中で止まっていた(段: ${g.phase})ので、起動のときに前の版へ戻しました`, at: new Date().toISOString() };
  st.retryAfter = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  st.notice = { level: "error", message: `新しい版 ${target} への入れ替えが途中で止まっていたので、前の版 ${from} に戻しました。投稿・設定はそのままです。24時間後にもう一度試します。` };
  delete st.pending;
  st.guard = { ...g, phase: "done" };
  try { writeFileSync(stateFile, JSON.stringify(st, null, 2)); } catch { /* 記録できなくても戻したフォルダで起動する */ }
  return "restored";
}

const recovered = recoverInterruptedUpdate();
if (recovered === "busy") {
  console.log("自動更新で本体を入れ替えている最中です。終われば自動で起動します。");
  process.exit(0);
}
if (recovered === "restored") {
  // 戻したフォルダの start.js で起動し直す(このプロセスが読み込んだのは新旧混ざった方かもしれないため)
  const { spawn } = await import("node:child_process");
  spawn(process.execPath, [join(here, "start.js")], { cwd: here, detached: true, windowsHide: true, stdio: "ignore", env: process.env }).unref();
  process.exit(0);
}

let startServer, appendErrorLog;
try {
  ({ startServer, appendErrorLog } = await import("./server.js"));
} catch (error) {
  // 本体が読み込めない(壊れた版・欠けたファイル)。自動更新の途中なら前の版に戻して起動し直す
  if (recoverInterruptedUpdate({ afterFailure: true }) === "restored") {
    const { spawn } = await import("node:child_process");
    spawn(process.execPath, [join(here, "start.js")], { cwd: here, detached: true, windowsHide: true, stdio: "ignore", env: process.env }).unref();
    process.exit(0);
  }
  throw error;
}
const port = Number(process.env.PORT || 4173);
const url = `http://localhost:${port}`;
const dataDir = process.env.THREADS_DATA_DIR || join(here, "data");
const lifecycleLog = join(dataDir, "lifecycle.log");

function appendLifecycle(event, extra = {}) {
  try {
    mkdirSync(dataDir, { recursive: true });
    const safe = {
      at: new Date().toISOString(),
      event,
      pid: process.pid,
      port,
      dataDirName: dataDir.split(/[\\/]/).pop(),
      ...extra
    };
    appendFileSync(lifecycleLog, `${JSON.stringify(safe)}\n`, "utf8");
  } catch {
    // lifecycle logging must never prevent the app from starting.
  }
}

async function alreadyRunningHere() {
  try {
    const res = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(3000) });
    // 401 はアクセスキー付きで動いているこのツール。200 は鍵なしで動いているこのツール
    return res.status === 200 || res.status === 401;
  } catch {
    return false;
  }
}

function openBrowser() {
  if (process.env.THREADS_NO_BROWSER) return; // 自動起動（タスクスケジューラ）から呼ばれたときはブラウザを開かない
  const opener = process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`;
  exec(opener);
}

async function writeStartupErrorLog(originalError) {
  try {
    await appendErrorLog(originalError);
    return true;
  } catch (logError) {
    appendLifecycle("start-error-log-failed", {
      code: logError.code || "",
      originalCode: originalError.code || ""
    });
    console.error("Failed to write startup error log:", logError.code || "UNKNOWN");
    return false;
  }
}

try {
  appendLifecycle("start-attempt");
  await startServer(port);
  appendLifecycle("start-listening");
  // 利用者が「停止」で止めたときの印(見張り役が起こし直さないための印)は、本体が起動したら消す。ログイン時の自動起動で戻るのは従来どおり
  try { unlinkSync(join(dataDir, "watchdog.stopped")); } catch { /* 印が無ければ何もしない */ }
} catch (error) {
  process.exitCode = 1;
  appendLifecycle("start-error", { code: error.code || "", message: String(error.message || "").slice(0, 200) });
  if (error.code === "EADDRINUSE") {
    if (await alreadyRunningHere()) {
      console.log(`Threads運用アシスタントは既に起動しています（自動起動、または別の黒い画面）。`);
      console.log(`ブラウザで ${url} を開いてください。止めるときは 停止.cmd。`);
      openBrowser();
    } else {
      console.log(`ポート${port}を別のプログラムが使っています。そのプログラムを終了するか、環境変数 PORT で別の番号を指定してください。`);
      await writeStartupErrorLog(error);
    }
  } else if (error.code === "ELOCKED") {
    // 同じデータ置き場を別の本体がすでに動かしている（別のポート・別の黒い画面）。異常ではなく、二重起動を止めた正常な動き
    console.log(error.message);
    console.log("すでに起動している本体を使ってください。止めるときは 停止.cmd。");
  } else {
    console.error("起動に失敗しました:", error.message);
    if (await writeStartupErrorLog(error)) {
      console.error("詳細は data/server-error.log に記録しました。");
    }
  }
} finally {
  if (!process.exitCode) {
    console.log("Threads運用アシスタントを起動しました。");
    console.log(`画面: ${url}`);
    console.log("この黒い画面を閉じるとサーバーが止まります。閉じずに置いておいてください。");
    openBrowser();
  }
}

process.on("exit", (code) => appendLifecycle("process-exit", { code }));
process.on("SIGINT", () => {
  appendLifecycle("signal", { signal: "SIGINT" });
  process.exit(130);
});
process.on("SIGTERM", () => {
  appendLifecycle("signal", { signal: "SIGTERM" });
  process.exit(143);
});

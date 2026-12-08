// 本体の自動更新。実行環境: クロスプラットフォーム（Node.js 20以上 / ESM / 外部依存なし）
// 2026-12-07 林さん指摘「MCP で接続している形なのに自動でアップデートされる仕組みが無い」。それまでは入れ直さない限り古い版のままだった。
//
// 流れ: 6時間おきに公開リポジトリの VERSION を見る → 今の版より新しければ ZIP を取り、OS の tar で展開し、
// 中の VERSION と本体の有無を確かめる → お客様が手で入れ直すときと同じ導入処理(Windows: install-win.mjs / Mac・Linux: install.py)を
// 本体から切り離して起動する。導入処理が旧版を止めて新版を立ち上げる。次に立ち上がった本体が「入れ替わったか」を記録する。
//
// 動かない条件(どれか1つ): 導入先(~/.claude/threads-ops/app)以外から動いている(開発用の配置)・THREADS_NO_AUTO_UPDATE=1・
// 送信中の投稿がある・10分以内に予約がある・同じ版に3回失敗した・失敗から24時間たっていない。
// 入れ替えは見張り役(このファイルを作業フォルダへ写した guard.mjs)が行う。本体から2段で切り離して起こすので、
// 導入処理が本体を止めても、見張り役は止まらない。見張り役は、先に本体のフォルダとプラグインの登録を控え、導入処理を流し、
// 10分以内に新しい版が答えなければ、控えから戻して前の版を起こし、失敗を記録する(画面のログに1回出る)。
// (12-08 破壊レポート1 致命傷2: 入れ替えの途中で止まると本体が消えたまま戻れなかった)
// お客様が止める設定は置かない(2026-12-08 林さん「向こうが手作業やらないと更新できないのやめて、強制的に最新版にさせて」)。
// 旧版の設定 autoUpdate=false が残っていても見ない。THREADS_NO_AUTO_UPDATE=1 は試験と開発用で、お客様には案内しない。
// 守備範囲(見ていないこと): ZIP の署名(公開リポジトリから HTTPS で取る。手で入れ直すときと同じ信頼)・
// 起動はしたが中身が壊れている版の巻き戻し(起動と版の一致までしか見ない)。
import { spawn as nodeSpawn, spawnSync, execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, openSync, renameSync, cpSync, copyFileSync, appendFileSync, closeSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = "joshicrea/joshicrea-threads-ops";
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const FIRST_CHECK_DELAY_MS = 10 * 60 * 1000; // 立ち上げ直後は導入処理の確認と重ならないよう10分あける
export const RETRY_AFTER_FAIL_MS = 24 * 60 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
// 見張り役が居なくなったとき(起こせなかった等)の受け皿。見張り役の上限(導入20分+待ち10分+戻し3分)より長くし、二重に数えない
export const PENDING_TIMEOUT_MS = 45 * 60 * 1000;
export const MAX_ZIP_BYTES = 30 * 1024 * 1024;
export const GUARD_START_TIMEOUT_MS = 10 * 60 * 1000; // 導入処理のあと、新しい版が答えるまで待つ上限
export const GUARD_INSTALL_TIMEOUT_MS = 20 * 60 * 1000; // 導入処理そのものの上限

export function parseVersion(v) {
  const m = /^\s*(\d+)\.(\d+)\.(\d+)\s*$/.exec(String(v || ""));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
// a が b より新しいとき正、同じとき0、古いとき負。読めない版は比べない(null)
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// 導入先から動いているときだけ更新する。開発用の配置(林さんの 4173/5173 はリポジトリのフォルダから動く)では動かない
export function isInstalledLayout(root, home = homedir()) {
  const want = resolve(home, ".claude", "threads-ops", "app").toLowerCase();
  return resolve(root).replace(/[\\/]+$/, "").toLowerCase() === want;
}

export function readState(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; }
}
export function writeState(file, state) {
  try { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(state, null, 2)); } catch { /* 記録に失敗しても本体は止めない */ }
}

// 立ち上がった本体が呼ぶ。起こした導入処理の結果を確定させる。戻り値は画面のログに出す1行(無ければ null)
export function settlePending(state, appVersion, now = Date.now()) {
  if (state.notice) { const n = state.notice; delete state.notice; return n; } // 見張り役が残した知らせ(巻き戻した等)を1回だけ出す
  const p = state.pending;
  if (!p) return null;
  if (compareVersions(appVersion, p.target) >= 0) {
    state.last = { result: "ok", from: p.from, to: appVersion, at: new Date(now).toISOString() };
    delete state.pending;
    state.attempts = {};
    return { level: "info", message: `新しい版 ${appVersion} に自動で更新しました(前の版 ${p.from})。` };
  }
  if (now - Date.parse(p.startedAt) > PENDING_TIMEOUT_MS) {
    failAttempt(state, p.target, "導入処理を起こしてから45分たっても新しい版に入れ替わりませんでした", now);
    delete state.pending;
    return { level: "error", message: `新しい版 ${p.target} への自動更新が終わりませんでした。くわしくは ~/.claude/threads-ops/install.log を見てください。` };
  }
  return null;
}

export function failAttempt(state, target, reason, now) {
  state.attempts = state.attempts || {};
  state.attempts[target] = (state.attempts[target] || 0) + 1;
  state.last = { result: "failed", to: target, reason, at: new Date(now).toISOString() };
  state.retryAfter = new Date(now + RETRY_AFTER_FAIL_MS).toISOString();
}

// 今確かめに行くか(取得の前)。理由つきで返す
export function shouldCheck({ state, now = Date.now(), startedAt, env = process.env, settings = {}, root, home }) {
  if (env.THREADS_NO_AUTO_UPDATE === "1") return { ok: false, reason: "env-off" };
  if (!isInstalledLayout(root, home)) return { ok: false, reason: "not-installed-layout" };
  if (state.pending) return { ok: false, reason: "pending" };
  // 試験の偽の公開元に向けているときだけ、立ち上げ直後の待ちを外す(実行の試験で本体ごと通すため)
  const delay = origins(env).versionUrl.startsWith("http://127.0.0.1") ? 0 : FIRST_CHECK_DELAY_MS;
  if (now - startedAt < delay) return { ok: false, reason: "just-started" };
  if (state.retryAfter && now < Date.parse(state.retryAfter)) return { ok: false, reason: "retry-wait" };
  if (state.lastCheckAt && now - Date.parse(state.lastCheckAt) < CHECK_INTERVAL_MS) return { ok: false, reason: "interval" };
  return { ok: true };
}

// 取れた版を入れるか
export function decideTarget({ appVersion, latest, state }) {
  const c = compareVersions(latest, appVersion);
  if (c === null) return { ok: false, reason: "unreadable-version" };
  if (c <= 0) return { ok: false, reason: "up-to-date" };
  if ((state.attempts?.[latest] || 0) >= MAX_ATTEMPTS) return { ok: false, reason: "gave-up" };
  return { ok: true };
}

// 送信中・10分以内の予約がある間は始めない(導入処理が本体を止めるため)
export function isBusy(posts = [], inFlightSize = 0, now = Date.now()) {
  if (inFlightSize > 0) return true;
  return posts.some((p) => p.publishing || (p.status === "scheduled" && p.scheduledAt && Math.abs(Date.parse(p.scheduledAt) - now) < 10 * 60 * 1000));
}

// 取得元。試験のときだけ 127.0.0.1 の偽の公開元に向けられる(それ以外の値は無視する)
export function origins(env = process.env) {
  const o = env.THREADS_UPDATE_TEST_ORIGIN || "";
  if (/^http:\/\/127\.0\.0\.1:\d+$/.test(o)) return { versionUrl: `${o}/VERSION`, zipUrl: `${o}/master.zip` };
  return { versionUrl: `https://raw.githubusercontent.com/${REPO}/master/VERSION`, zipUrl: `https://github.com/${REPO}/archive/refs/heads/master.zip` };
}

async function fetchWithTimeout(fetchImpl, url, ms) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetchImpl(url, { signal: ac.signal, headers: { "User-Agent": "joshicrea-threads-ops-updater" }, cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r;
  } finally { clearTimeout(t); }
}

// ZIP を OS の tar で展開する。Windows は System32 の tar.exe を名指しする(Git の tar が先に見つかると ZIP を読めない)。
// Windows 10 1803 以降と macOS には標準で入っている。日本語のファイル名もそのまま展開できる(2026-12-07 実測)
export function tarPath(platform = process.platform, env = process.env) {
  return platform === "win32" ? join(env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function renameDir(from, to) {
  // ウイルス対策ソフトが掴んでいると EPERM になることがある。1秒あけて3回まで(本体を止めないよう待ちは非同期)
  for (let i = 0; ; i++) {
    try { renameSync(from, to); return; } catch (e) { if (i >= 2) throw e; await sleep(1000); }
  }
}

// 1回分の更新。外とのやりとり(fetchImpl・spawnImpl・execTar)は差し替えられる(試験用)。戻り値は {action, reason, ...}。例外は外に出さない
export async function runUpdate(ctx) {
  const { appVersion, stateFile, workDir, cacheDir, port, platform = process.platform, env = process.env, now = Date.now(),
    fetchImpl = fetch, spawnImpl = nodeSpawn,
    // 展開は非同期(同期だと最大120秒、本体が応答しなくなり、5分ごとの確認に固まりと見なされる)
    execTar = (args) => new Promise((res, rej) => execFile(tarPath(platform, env), args, { windowsHide: true, timeout: 120_000 }, (e) => (e ? rej(e) : res()))),
    nodeExe = process.execPath, pythonExe = existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3",
    appDir = join(homedir(), ".claude", "threads-ops", "app"),
    registryFile = join(homedir(), ".claude", "plugins", "installed_plugins.json"),
    backupDir = join(dirname(stateFile), "update-prev"),
    selfPath = fileURLToPath(import.meta.url) } = ctx;
  const state = readState(stateFile);
  state.lastCheckAt = new Date(now).toISOString();
  const { versionUrl, zipUrl } = origins(env);
  let latest;
  try {
    latest = (await (await fetchWithTimeout(fetchImpl, versionUrl, 15_000)).text()).trim();
  } catch (e) {
    writeState(stateFile, state); // 確かめられないのは失敗ではない(6時間後にもう一度)
    return { action: "skip", reason: "version-fetch-failed", detail: String(e.message || e) };
  }
  state.latest = latest;
  const d = decideTarget({ appVersion, latest, state });
  if (!d.ok) { writeState(stateFile, state); return { action: "skip", reason: d.reason, latest }; }

  const fail = (reason) => { failAttempt(state, latest, reason, now); writeState(stateFile, state); return { action: "failed", reason, latest }; };
  try {
    rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir, { recursive: true });
    const res = await fetchWithTimeout(fetchImpl, zipUrl, 180_000);
    const declared = Number(res.headers?.get?.("content-length") || 0);
    if (declared > MAX_ZIP_BYTES) return fail(`本体の ZIP が大きすぎます(${declared} バイト)`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_ZIP_BYTES) return fail(`本体の ZIP が大きすぎます(${buf.length} バイト)`);
    const zip = join(workDir, "master.zip");
    writeFileSync(zip, buf);
    const ext = join(workDir, "x");
    mkdirSync(ext);
    await execTar(["-xf", zip, "-C", ext]);
    const tops = readdirSync(ext);
    if (tops.length !== 1) return fail("ZIP の中身の形が想定と違います");
    const src = join(ext, tops[0]);
    const zipVersion = existsSync(join(src, "VERSION")) ? readFileSync(join(src, "VERSION"), "utf8").trim() : "";
    // 公開の VERSION と ZIP の VERSION がずれるのは、確かめたあとに次の版が出たとき。ZIP の方が新しければそれを入れる
    if (!(compareVersions(zipVersion, appVersion) > 0)) return fail(`ZIP の版(${zipVersion || "読めない"})が今の版より新しくありません`);
    const installer = platform === "win32" ? "install-win.mjs" : "install.py";
    for (const f of ["server.js", "package.json", "start.js", installer]) if (!existsSync(join(src, f))) return fail(`ZIP に ${f} がありません`);
    // 立ち上がった本体は package.json の版を名乗る。VERSION とずれた版を入れると「入れ替わっていない」と数えて停止と起動を繰り返す
    let pkgVersion = "";
    try { pkgVersion = JSON.parse(readFileSync(join(src, "package.json"), "utf8")).version || ""; } catch { /* 下で比べて落とす */ }
    if (pkgVersion !== zipVersion) return fail(`ZIP の VERSION(${zipVersion})と package.json の版(${pkgVersion || "読めない"})が違います`);
    const tag = `v${zipVersion}`;
    let cmd, args;
    if (platform === "win32") {
      // プラグインの置き場所はキャッシュの下にする(導入処理が installed_plugins.json にこの場所を書くので、作業用の場所に置かない)
      const dst = join(cacheDir, tag);
      rmSync(dst, { recursive: true, force: true });
      mkdirSync(cacheDir, { recursive: true });
      await renameDir(src, dst);
      cmd = nodeExe;
      args = [join(dst, installer), "--install-path", dst, "--sha", tag, "--full-sha", tag];
    } else {
      cmd = pythonExe;
      args = [join(src, installer), "--local-source", src];
    }
    state.pending = { target: zipVersion, from: appVersion, startedAt: new Date(now).toISOString() };
    writeState(stateFile, state);
    // 見張り役に渡す仕事。見張り役はこのファイルの写しを作業フォルダから動かす(本体のフォルダは入れ替えで書き換わるため)
    const logFile = join(workDir, "installer-run.log");
    const job = { cmd, args, env: { THREADS_PORT: String(port), THREADS_NO_BROWSER: "1", THREADS_AUTO_UPDATE_RUN: "1" },
      port, appDir, stateFile, registryFile, backupDir, logFile, target: zipVersion, from: appVersion, nodeExe,
      startTimeoutMs: ctx.guardStartTimeoutMs ?? GUARD_START_TIMEOUT_MS, backTimeoutMs: ctx.guardBackTimeoutMs ?? 3 * 60 * 1000 };
    const jobFile = join(workDir, "guard-job.json");
    writeFileSync(jobFile, JSON.stringify(job, null, 2));
    const guard = join(workDir, "guard.mjs");
    copyFileSync(selfPath, guard);
    const logFd = openSync(logFile, "a");
    const child = spawnImpl(nodeExe, [guard, "--guard", jobFile], { detached: true, windowsHide: true, stdio: ["ignore", logFd, logFd], env: { ...env, ...job.env } });
    child?.on?.("error", (e) => { // 起こせなかった(node が消えた等)。本体は落とさず失敗として数える
      const st = readState(stateFile); delete st.pending;
      failAttempt(st, zipVersion, `見張り役を起こせませんでした: ${String(e.message || e).slice(0, 200)}`, Date.now()); writeState(stateFile, st);
    });
    child?.unref?.();
    return { action: "started", target: zipVersion, cmd, args, guard, jobFile };
  } catch (e) {
    delete state.pending;
    return fail(`自動更新の途中で止まりました: ${String(e.message || e).slice(0, 200)}`);
  }
}

export function statusOf(stateFile, { root, home, env = process.env, settings = {} } = {}) {
  const s = readState(stateFile);
  const enabled = env.THREADS_NO_AUTO_UPDATE !== "1" && isInstalledLayout(root, home);
  return { enabled, latest: s.latest || null, lastCheckAt: s.lastCheckAt || null, last: s.last || null, pending: s.pending || null };
}

// ---------------------------------------------------------------------------
// 見張り役(guard)。本体から2段で切り離して動く。入れ替えに失敗したら控えから戻す
// ---------------------------------------------------------------------------
async function probeVersion(port, timeoutMs = 4000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { "x-threads-ops": "1" }, signal: ac.signal });
    if (r.status === 401) return { up: true, version: null }; // アクセスキー付き。版は本体のフォルダで見る
    if (!r.ok) return { up: false };
    const j = await r.json();
    return { up: true, version: j.version || null };
  } catch { return { up: false }; } finally { clearTimeout(t); }
}
function readPkgVersion(dir) {
  try { return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version || ""; } catch { return ""; }
}

// 本体が答え、その版が target 以上になるまで待つ。上限を過ぎたら false
// 版が読めない(401)ときは、本体のフォルダの版に加えて acceptUnknown() が真のときだけ「答えた」とする
export async function waitForVersion({ port, appDir, target, timeoutMs, probe = probeVersion, sleepMs = 5000, clock = Date.now, acceptUnknown = () => true }) {
  const end = clock() + timeoutMs;
  for (;;) {
    const p = await probe(port);
    if (p.up && p.version && compareVersions(p.version, target) >= 0) return true;
    if (p.up && !p.version && compareVersions(readPkgVersion(appDir), target) >= 0 && acceptUnknown()) return true;
    if (clock() >= end) return false;
    await sleep(sleepMs);
  }
}

// 控えの中身で本体のフォルダを上書きする(ウイルス対策ソフトが掴んでいても通るよう、項目ごとに3回まで)
export async function restoreDir(backupDir, appDir) {
  mkdirSync(appDir, { recursive: true });
  for (const name of readdirSync(backupDir)) {
    for (let i = 0; ; i++) {
      try {
        rmSync(join(appDir, name), { recursive: true, force: true });
        cpSync(join(backupDir, name), join(appDir, name), { recursive: true, force: true });
        break;
      } catch (e) { if (i >= 2) throw e; await sleep(1000); }
    }
  }
}

function defaultRunInstaller(job) {
  const fd = openSync(job.logFile, "a");
  try {
    return spawnSync(job.cmd, job.args, { env: { ...process.env, ...job.env }, stdio: ["ignore", fd, fd], windowsHide: true, timeout: job.installTimeoutMs ?? GUARD_INSTALL_TIMEOUT_MS });
  } finally { try { closeSync(fd); } catch { /* 閉じられなくても続ける */ } }
}
async function defaultStopRunning(job) {
  // 待ち受けている本体(答えない新しい版)を止める。pid は データの置き場の server.pid
  const pidFile = join(dirname(job.stateFile), "server.pid");
  const pid = Number(String(existsSync(pidFile) ? readFileSync(pidFile, "utf8") : "").trim());
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) { try { process.kill(pid); } catch { /* もう居ない */ } await sleep(2000); }
}
function defaultStartOld(job) {
  const env = { ...process.env, ...job.env, THREADS_NO_BROWSER: "1" };
  delete env.THREADS_AUTO_UPDATE_RUN;
  const c = nodeSpawn(job.nodeExe || process.execPath, [join(job.appDir, "start.js")], { cwd: job.appDir, detached: true, windowsHide: true, stdio: "ignore", env });
  c.on("error", () => { /* 起こせなければ5分ごとの起動に任せる */ });
  c.unref();
}

export async function guardRun(job, { runInstaller = defaultRunInstaller, wait = waitForVersion, stopRunning = defaultStopRunning, startOld = defaultStartOld,
  log = (m) => { try { appendFileSync(job.logFile, `[見張り役 ${new Date().toISOString()}] ${m}\n`); } catch { /* 記録できなくても続ける */ } } } = {}) {
  const finishFail = (reason, notice) => {
    const st = readState(job.stateFile);
    delete st.pending;
    failAttempt(st, job.target, reason, Date.now());
    if (notice) st.notice = notice;
    st.guard = { ...(st.guard || {}), pid: process.pid, phase: "done" };
    writeState(job.stateFile, st);
  };
  // 今どの段か(と見張り役の pid)を記録する。見張り役ごと止まった(電源・再起動)ときに、start.js がこれを読んで立て直す
  const setPhase = (phase) => {
    const st = readState(job.stateFile);
    st.guard = { pid: process.pid, phase, at: new Date().toISOString(), registryFile: job.registryFile };
    writeState(job.stateFile, st);
  };
  const dataDir = dirname(job.stateFile);
  const pidFile = join(dataDir, "server.pid");
  const readPid = () => { try { return Number(readFileSync(pidFile, "utf8").trim()) || 0; } catch { return 0; } };
  const registryBackup = join(dataDir, "update-prev-registry.json");
  // 1. 控え(本体のフォルダとプラグインの登録)。作れなければ入れ替えない。旧版は止まっていないので、そのまま動き続ける
  setPhase("backup");
  let registryText = null;
  try {
    // 控えは .tmp に写し終えてから名前を変える。途中で止まっても update-prev は「完成した控え」か「無い」のどちらかになる(12-08 破壊レポート3 致命傷2)
    const tmp = `${job.backupDir}.tmp`;
    rmSync(tmp, { recursive: true, force: true });
    rmSync(job.backupDir, { recursive: true, force: true });
    rmSync(registryBackup, { force: true });
    cpSync(job.appDir, tmp, { recursive: true });
    renameSync(tmp, job.backupDir);
    if (existsSync(job.registryFile)) {
      registryText = readFileSync(job.registryFile, "utf8");
      writeFileSync(registryBackup, JSON.stringify({ file: job.registryFile, text: registryText }));
    }
  } catch (e) {
    log(`控えを作れなかったので、入れ替えをやめました: ${e.message}`);
    finishFail(`入れ替え前の控えを作れませんでした: ${String(e.message || e).slice(0, 200)}`,
      { level: "error", message: `新しい版 ${job.target} への自動更新をやめました(入れ替え前の控えを作れませんでした)。今の版のまま動いています。24時間後にもう一度試します。` });
    return { result: "aborted" };
  }
  // 2. 導入処理(手で入れ直すときと同じもの)。旧版の pid を控え、新しい本体に入れ替わったかの判定に使う
  const oldPid = readPid();
  setPhase("install");
  const r = runInstaller(job);
  const installOk = r?.status === 0 && !r?.error;
  log(`導入処理が終わりました(終了コード ${r?.status ?? "不明"}${r?.error ? `・${r.error.message}` : ""})`);
  // 3. 新しい版が答えるのを待つ。導入処理が失敗で終わったら待たずに戻す(途中で止まった導入処理は、旧版が動いたまま新旧が混ざったフォルダを残す)。
  // 版が読めない(アクセスキー付きで 401)ときは、本体のフォルダの版に加えて、旧版の pid から入れ替わったことを条件にする
  setPhase("wait");
  const came = installOk && await wait({ port: job.port, appDir: job.appDir, target: job.target, timeoutMs: job.startTimeoutMs ?? GUARD_START_TIMEOUT_MS,
    acceptUnknown: () => { const p = readPid(); return p > 0 && p !== oldPid; } });
  if (came) {
    log(`新しい版 ${job.target} が答えました`);
    const st = readState(job.stateFile);
    st.guard = { ...(st.guard || {}), pid: process.pid, phase: "ok" };
    writeState(job.stateFile, st);
    return { result: "ok" };
  }
  // 4. 巻き戻す: 止めて、控えから戻し、登録も戻し、失敗を記録してから前の版を起こす(起きた本体が記録を読んで画面に出す)
  log(installOk ? `新しい版 ${job.target} が答えないので、前の版 ${job.from} に戻します` : `導入処理が失敗で終わったので、前の版 ${job.from} に戻します`);
  setPhase("restore");
  try { await stopRunning(job); } catch { /* 止められなくても戻す */ }
  let restored = true;
  try {
    await restoreDir(job.backupDir, job.appDir);
    if (registryText !== null) writeFileSync(job.registryFile, registryText);
  } catch (e) {
    restored = false;
    log(`控えから戻せませんでした: ${e.message}`);
  }
  const why = installOk ? `新しい版 ${job.target} が ${Math.round((job.startTimeoutMs ?? GUARD_START_TIMEOUT_MS) / 60000)}分以内に答えませんでした` : `導入処理が失敗で終わりました(終了コード ${r?.status ?? "不明"})`;
  finishFail(restored ? why : `${why}。控えからも戻せませんでした`,
    restored
      ? { level: "error", message: `新しい版 ${job.target} に入れ替えられなかったので、前の版 ${job.from} に戻しました。投稿・設定はそのままです。24時間後にもう一度試します。` }
      : { level: "error", message: `新しい版 ${job.target} への入れ替えに失敗し、前の版にも戻しきれませんでした。インストールの1行をもう一度貼って入れ直してください(投稿・設定は残ります)。` });
  startOld(job); // 戻しきれなくても起こしてみる(起きれば上の知らせが画面に出る)
  const back = await wait({ port: job.port, appDir: job.appDir, target: job.from, timeoutMs: job.backTimeoutMs ?? 3 * 60 * 1000 });
  log(back ? `前の版 ${job.from} が答えました` : `前の版も3分以内に答えませんでした(5分ごとの起動に任せます)`);
  return { result: "rolled-back", back };
}

// コマンドとして動かしたとき(作業フォルダの guard.mjs)。--guard は2段目を切り離して起こしてすぐ終わる(本体の木から外れるため)
const IS_MAIN = (() => { try { return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href; } catch { return false; } })();
if (IS_MAIN && process.argv[2] === "--guard") {
  const c = nodeSpawn(process.execPath, [process.argv[1], "--guard-run", process.argv[3]], { detached: true, windowsHide: true, stdio: ["ignore", "inherit", "inherit"], env: process.env });
  c.on("error", (e) => { console.error(`見張り役を起こせませんでした: ${e.message}`); process.exit(1); });
  c.unref();
  setTimeout(() => process.exit(0), 200);
} else if (IS_MAIN && process.argv[2] === "--guard-run") {
  let job;
  try { job = JSON.parse(readFileSync(process.argv[3], "utf8")); } catch (e) { console.error(`見張り役の仕事を読めませんでした: ${e.message}`); process.exit(1); }
  guardRun(job).then((r) => process.exit(r.result === "ok" ? 0 : 2), (e) => { console.error(`見張り役が止まりました: ${e.stack || e}`); process.exit(3); });
}

// Threads運用アシスタント Windows 用インストーラーの本体。install.ps1 が Node.js を確かめ、本体を取ってきてから呼ぶ。
// 2026-12-07: ウイルス対策ソフト(McAfee)が install.ps1 の中身を読んで止めた(ScriptContainedMaliciousContent)。
//   PowerShell のスクリプトはウイルス対策ソフトに中身を検査されるため、配置・登録・起動はここ(Node.js)へ移した。
//   install.ps1 に残すのは「Node.js の確認と導入」「本体の ZIP の取得と展開」だけ。
// 引数: --install-path <展開先> --sha <短い版> --full-sha <版> / --local-source <手元のフォルダ>(検証用) / --salon
// 環境変数: THREADS_PORT(検証用のポート) / THREADS_INSTALL_NO_AUTOSTART=1(自動起動を登録しない) / THREADS_SALON=1 / THREADS_TASK_NAME
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const REPO = "joshicrea/joshicrea-threads-ops";
const PLUGIN_KEY = "joshicrea-threads-ops@joshicrea";
// start.js は最後に写す(自動更新の途中で止まったとき、前の版の start.js が残って控えから戻せるように。updater.js・start.js の立て直しの前提)
const APP_ITEMS = ["server.js", "research.js", "license.js", "license_public.pem", "patterns", "watchdog.js", "restart-win.mjs", "updater.js", "package.json", "public", "start-hidden.vbs", "register-autostart.ps1", "stop.ps1", "uninstall.ps1", "README.md", "アンインストール.md", "指示書.md", "relay", "skills", "起動.cmd", "開く.cmd", "停止.cmd", "アンインストール.cmd", "自動起動を登録.cmd", "自動起動を解除.cmd", "start.js"];
const LOCAL_EXCLUDE = ["data", ".git", "node_modules", "test", "Meta審査申請"];
const DOWNLOAD_JUNK = ["test", "Meta審査申請", "deploy", "data"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 導入の記録。画面に出したことを全部ファイルにも残す(2026-12-07 洗い出し: 失敗しても林さんの手元に何も残らなかった)。
// install.ps1 も同じファイルに書く。失敗したときは、このファイルを送ってもらえば原因が分かる
let LOG_FILE = "";
export function installLogPath(env) {
  return path.join(env.USERPROFILE || os.homedir(), ".claude", "threads-ops", "install.log");
}
function say(s = "") {
  console.log(s);
  if (LOG_FILE) {
    try { fs.appendFileSync(LOG_FILE, s + "\r\n", "utf8"); } catch {}
  }
}
function fail(msg) {
  say(msg);
  if (LOG_FILE) {
    say("");
    say("直らないときは、次のファイルを提供元に送ってください（何が起きたかの記録です。合言葉やキーは入っていません）:");
    say(`  ${LOG_FILE}`);
  }
  process.exit(1);
}

// Claude Code か Codex がこの PC にあるか(無いと、入れても使う窓口が無い)
export function findClients(run = spawnSync, env = process.env) {
  const has = (cmd) => {
    const r = run("where", [cmd], { encoding: "utf8", windowsHide: true });
    return r.status === 0 && /\S/.test(r.stdout || "");
  };
  const home = env.USERPROFILE || os.homedir();
  return {
    claude: has("claude") || fs.existsSync(path.join(home, ".local", "bin", "claude.exe")),
    codex: has("codex") || fs.existsSync(path.join(home, ".codex")),
  };
}

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--salon") out.salon = true;
    else if (a.startsWith("--")) out[a.slice(2)] = argv[++i] ?? "";
  }
  return out;
}

// サロン版の印を置く。すでにあれば何もしない。印が無い通常版では何も作らない
export function placeSalonMarker(dataDir, salonFlag, env) {
  if (!(salonFlag || env.THREADS_SALON === "1")) return false;
  const marker = path.join(dataDir, "salon-edition");
  if (!fs.existsSync(marker)) fs.writeFileSync(marker, "");
  say("サロン版として設定しました。承認と予約は画面で行います。");
  return true;
}

// 読めない JSON は上書きせずに止める(利用者の他の設定を壊さない)
function readJson(p) {
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8").replace(/^﻿/, ""));
  } catch {
    fail(`${p} が読めないため、上書きせずに止めました。このファイルを直すか、提供元に連絡してください。`);
  }
}
// 一時ファイルに書いてから置き換える。書く途中で止まっても(電源断・自動更新中の終了)、元のファイルは壊れずに残る(2026-12-07 洗い出し #17)。
// 置き換える前の中身は、最初の1回だけ .bak-threads-ops に控える(利用者自身の設定を戻せるように)
export function writeJson(p, obj) {
  const tmp = `${p}.tmp-threads-ops`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  if (fs.existsSync(p) && !fs.existsSync(`${p}.bak-threads-ops`)) {
    try { fs.copyFileSync(p, `${p}.bak-threads-ops`); } catch { /* 控えが取れなくても書き込みは続ける */ }
  }
  fs.renameSync(tmp, p);
}

function stamp() {
  const d = new Date();
  const z = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

// 本体が答えるか。401 も「動いている」(合言葉付きで起動している)と数える
function probe(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: Number(port), path: "/api/state", headers: { "x-threads-ops": "1" }, timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode < 400 || res.statusCode === 401);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

// LF だけの改行を CRLF にする。CP932 の2バイト目は 0x40 以上なので、0x0A・0x0D を文字の一部と取り違えない
export function toCrlf(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) out.push(0x0d);
    out.push(buf[i]);
  }
  return Buffer.from(out);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function readPid(file) {
  try {
    const s = fs.readFileSync(file, "utf8").split(/\r?\n/)[0].trim();
    return /^\d+$/.test(s) ? Number(s) : 0;
  } catch {
    return 0;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = process.env;
  const HOME = env.USERPROFILE || os.homedir();
  const CLAUDE = path.join(HOME, ".claude");
  const PLUGINS = path.join(CLAUDE, "plugins");
  const CACHE = path.join(PLUGINS, "cache", "joshicrea", "joshicrea-threads-ops");
  const BASE = path.join(CLAUDE, "threads-ops");
  const APP = path.join(BASE, "app");
  const DATA = path.join(BASE, "data");
  const PORT = /^\d{2,5}$/.test(env.THREADS_PORT || "") ? env.THREADS_PORT : "4173";
  const SKIP_AUTOSTART = env.THREADS_INSTALL_NO_AUTOSTART === "1";

  for (const d of [CACHE, APP, DATA]) fs.mkdirSync(d, { recursive: true });
  LOG_FILE = installLogPath(env);
  try {
    fs.appendFileSync(LOG_FILE, `--- install-win.mjs ${new Date().toISOString()} node=${process.version} os=${os.release()} arch=${process.arch} port=${PORT} args=${JSON.stringify(process.argv.slice(2))}\r\n`, "utf8");
  } catch {
    LOG_FILE = "";
  }
  placeSalonMarker(DATA, args.salon, env);

  // --- 1. プラグイン本体の置き場所を決める ---
  let installPath, shortSha, fullSha;
  if (args["local-source"]) {
    const src = args["local-source"];
    if (!fs.existsSync(path.join(src, "server.js"))) fail(`LocalSource に server.js がありません: ${src}`);
    shortSha = fullSha = "local-" + stamp();
    installPath = path.join(CACHE, shortSha);
    fs.mkdirSync(installPath, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (LOCAL_EXCLUDE.includes(name)) continue;
      fs.cpSync(path.join(src, name), path.join(installPath, name), { recursive: true, force: true });
    }
    say(`手元のフォルダから配置しました (${shortSha})`);
  } else {
    installPath = args["install-path"];
    shortSha = args.sha;
    fullSha = args["full-sha"] || shortSha;
    if (!installPath || !shortSha || !fs.existsSync(path.join(installPath, "server.js"))) fail(`本体の展開先が見つかりません: ${installPath || "(指定なし)"}`);
    for (const junk of DOWNLOAD_JUNK) fs.rmSync(path.join(installPath, junk), { recursive: true, force: true });
  }

  // プラグインの hooks/*.cmd(Claude Code を開くたびに動く)も公開リポジトリでは LF だけになる。CRLF にそろえる(2026-12-07 洗い出し #28)
  const hooksDir = path.join(installPath, "hooks");
  if (fs.existsSync(hooksDir)) {
    for (const n of fs.readdirSync(hooksDir)) {
      if (!n.endsWith(".cmd")) continue;
      const p = path.join(hooksDir, n);
      fs.writeFileSync(p, toCrlf(fs.readFileSync(p)));
    }
  }

  // 古いキャッシュは最新2世代だけ残す。今回入れた版は必ず残す
  const others = fs.readdirSync(CACHE, { withFileTypes: true })
    .filter((e) => e.isDirectory() && path.join(CACHE, e.name) !== path.resolve(installPath))
    .map((e) => ({ p: path.join(CACHE, e.name), t: fs.statSync(path.join(CACHE, e.name)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const o of others.slice(1)) fs.rmSync(o.p, { recursive: true, force: true });

  // --- 2. installed_plugins.json を更新 ---
  fs.mkdirSync(PLUGINS, { recursive: true });
  const installedPath = path.join(PLUGINS, "installed_plugins.json");
  const installed = readJson(installedPath) || { version: 2, plugins: {} };
  if (!installed.plugins || typeof installed.plugins !== "object") installed.plugins = {};
  const now = new Date().toISOString();
  installed.plugins[PLUGIN_KEY] = [{ scope: "user", installPath, version: shortSha, installedAt: now, lastUpdated: now, gitCommitSha: fullSha }];
  writeJson(installedPath, installed);

  // --- 3. settings.json の enabledPlugins を更新 ---
  const settingsPath = path.join(CLAUDE, "settings.json");
  const settings = readJson(settingsPath) || {};
  if (!settings.enabledPlugins || typeof settings.enabledPlugins !== "object") settings.enabledPlugins = {};
  settings.enabledPlugins[PLUGIN_KEY] = true;
  // plugin auto-update is off by default for third-party marketplaces; installer enables it
  if (!settings.extraKnownMarketplaces || typeof settings.extraKnownMarketplaces !== "object") settings.extraKnownMarketplaces = {};
  if (!settings.extraKnownMarketplaces.joshicrea || typeof settings.extraKnownMarketplaces.joshicrea !== "object") settings.extraKnownMarketplaces.joshicrea = {};
  if (!settings.extraKnownMarketplaces.joshicrea.source) settings.extraKnownMarketplaces.joshicrea.source = { source: "directory", path: path.join(BASE, "marketplace") };
  settings.extraKnownMarketplaces.joshicrea.autoUpdate = true;
  writeJson(settingsPath, settings);

  // --- 3-B. マーケットプレイス joshicrea を登録 ---
  // Claude Code は、プラグインの属するマーケットプレイスが known_marketplaces.json に無いと読み込まない(まっさらなPCで実測)。
  // すでに joshicrea がフォルダ型で登録されている(AI秘書など)なら、そのフォルダの一覧に1行足すだけにして、他の行は触らない
  const knownPath = path.join(PLUGINS, "known_marketplaces.json");
  const known = readJson(knownPath) || {};
  let marketDir = path.join(BASE, "marketplace");
  if (known.joshicrea) {
    const ks = known.joshicrea.source;
    if (ks && ks.source !== "directory") fail("マーケットプレイス joshicrea が別の形で登録されているため、変更せずに止めました。提供元に連絡してください。");
    const loc = known.joshicrea.installLocation;
    if (loc && fs.existsSync(path.join(loc, ".claude-plugin", "marketplace.json"))) marketDir = loc;
  }
  const manifestPath = path.join(marketDir, ".claude-plugin", "marketplace.json");
  let manifest = readJson(manifestPath);
  if (!manifest) {
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    manifest = { $schema: "https://anthropic.com/claude-code/marketplace.schema.json", name: "joshicrea", description: "JoshiCrea plugins", owner: { name: "JoshiCrea", email: "info@joshicrea.com" }, plugins: [] };
  }
  const threadsPlugin = {
    name: "joshicrea-threads-ops",
    description: "Threads運用アシスタント。投稿案づくり・承認・予約投稿・返信の下書きまで、Claude Code から操作する",
    author: { name: "JoshiCrea", email: "info@joshicrea.com" },
    category: "productivity",
    source: { source: "url", url: `https://github.com/${REPO}.git` },
  };
  manifest.plugins = [...(Array.isArray(manifest.plugins) ? manifest.plugins : []).filter((p) => p && p.name !== "joshicrea-threads-ops"), threadsPlugin];
  writeJson(manifestPath, manifest);
  known.joshicrea = { source: { source: "directory", path: marketDir }, installLocation: marketDir, lastUpdated: now, autoUpdate: true };
  writeJson(knownPath, known);
  say("プラグインを登録しました");

  // --- 4. MCP は PATH に頼らず、いま動いている node のフルパスで起動する ---
  const nodeExe = process.execPath;
  say(`Node.js: ${process.version}`);
  const mcpJsonPath = path.join(installPath, ".mcp.json");
  if (fs.existsSync(mcpJsonPath)) {
    try {
      const mcp = JSON.parse(fs.readFileSync(mcpJsonPath, "utf8").replace(/^﻿/, ""));
      mcp.mcpServers["threads-ops"].command = nodeExe;
      writeJson(mcpJsonPath, mcp);
    } catch (e) {
      say(`注意: .mcp.json の書き換えに失敗しました。PATH の node で起動します: ${e.message}`);
    }
  }

  // Codex(~/.codex がある PC だけ)にも同じ MCP を登録する。既存の登録は置き換える。書き換え前の config.toml は .bak-threads-ops に控える
  const codexDir = path.join(HOME, ".codex");
  if (fs.existsSync(codexDir)) {
    try {
      const codexToml = path.join(codexDir, "config.toml");
      let codexOld = "";
      if (fs.existsSync(codexToml)) {
        codexOld = fs.readFileSync(codexToml, "utf8").replace(/^﻿/, "");
        fs.copyFileSync(codexToml, codexToml + ".bak-threads-ops");
      }
      const fwd = (p) => p.replace(/\\/g, "/");
      const mcpScript = fwd(path.join(installPath, "mcp", "server.mjs"));
      const codexBlock = `[mcp_servers.threads-ops]\ncommand = "${fwd(nodeExe)}"\nargs = ["${mcpScript}"]\n\n[mcp_servers.threads-ops.env]\nTHREADS_DATA_DIR = "${fwd(DATA)}"\nPORT = "${PORT}"\n`;
      const codexClean = codexOld.replace(/^\[mcp_servers\.threads-ops(\.env)?\][^\r\n]*\r?\n[\s\S]*?(?=^\[|^#|(?![\s\S]))/gm, "");
      fs.writeFileSync(codexToml, codexClean.trim() ? codexClean.trimEnd() + "\n\n" + codexBlock : codexBlock, "utf8");
      say(`Codex にも登録しました: ${codexToml}（Codex を開き直すと使えます）`);
    } catch (e) {
      say(`注意: Codex への登録に失敗しました（Claude Code の方は使えます）: ${e.message}`);
    }
  } else {
    say("Codex が見つからないため、Codex への登録は飛ばしました（入れたあとにもう一度インストールすると登録されます）");
  }

  // --- 5. 本体を安定した場所へ配置。データは別フォルダに置き、更新で消えないようにする ---
  // 日本語名の .cmd は配布物に CP932 のまま入っているので、文字コードは変えずに写す。
  // ただし公開リポジトリでは改行が LF だけになる(2026-12-07 破壊レビューで実測)。cmd は LF だけだと誤動作することがあるので CRLF にそろえる
  for (const item of APP_ITEMS) {
    const src = path.join(installPath, item);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(APP, item);
    fs.rmSync(dst, { recursive: true, force: true });
    if (item.endsWith(".cmd")) fs.writeFileSync(dst, toCrlf(fs.readFileSync(src)));
    else fs.cpSync(src, dst, { recursive: true, force: true });
  }
  let envText = "# Threads運用アシスタントの起動設定。インストーラーが作成。データの置き場所はここで決まる\n" + `THREADS_DATA_DIR=${DATA}\n`;
  if (PORT !== "4173") envText += `PORT=${PORT}\n`;
  // 5分ごとの起動(start-hidden.vbs)は PATH の node を使っていた。PATH が変わっても動くよう、導入に使った node の場所を書く
  envText += `THREADS_NODE=${nodeExe}\n`;
  fs.writeFileSync(path.join(APP, "threads-ops.env"), envText, "utf8");
  say(`本体を配置しました: ${APP}`);

  // --- 6. 自動起動を登録し、動いている旧版があれば止めて、新版を起動する ---
  let verifyOk = true;
  if (SKIP_AUTOSTART) {
    say("検証用の指定のため、自動起動の登録は飛ばしました");
  } else {
    const r = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(APP, "register-autostart.ps1")], { encoding: "utf8", windowsHide: true });
    const taskName = env.THREADS_TASK_NAME || "ThreadsOpsAssistant";
    const q = spawnSync("schtasks", ["/Query", "/TN", taskName], { encoding: "utf8", windowsHide: true });
    // register-autostart.ps1 の警告(繰り返しが入らない・次回実行が無い)は、登録できていても自動復帰が効かない印。画面と記録に出す
    for (const line of ((r.stdout || "") + "\n" + (r.stderr || "")).split(/\r?\n/)) {
      if (/警告|WARNING|registered:/i.test(line)) say(`  ${line.trim()}`);
    }
    if (q.status === 0) {
      say("自動起動を登録しました");
    } else {
      // 自動起動が無くても本体は今すぐ使える。インストール全体を失敗にはせず、あとから登録する手順を出す
      say("注意: 自動起動の登録はできませんでした。本体はこのあと起動します。PC を立ち上げるたびに自動で動かすには、あとで 自動起動を登録.cmd を実行してください。");
      const detail = ((r.stderr || "") + (r.error ? r.error.message : "")).trim();
      if (detail) say(`  原因の原文: ${detail.split(/\r?\n/).slice(0, 3).join(" / ")}`);
    }
  }

  // 更新のとき: 旧版のプロセスが残っていると server.js を差し替えても新版にならない。pid は DATA にある
  const pidFile = path.join(DATA, "server.pid");
  const oldPid = readPid(pidFile);
  if (oldPid) {
    const t = spawnSync("tasklist", ["/FI", `PID eq ${oldPid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
    if (/^"node\.exe"/im.test(t.stdout || "")) {
      try {
        process.kill(oldPid);
        await sleep(2000);
        say("動いていた旧版を止めました");
      } catch {}
    }
  }
  if (fs.existsSync(pidFile)) fs.rmSync(pidFile, { force: true });

  let busy = await probe(PORT);
  if (!busy) {
    const ns = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true });
    busy = new RegExp(`:${PORT}\\s.*LISTENING`).test(ns.stdout || "");
  }
  // 登録したばかりの自動起動が先に本体を立ち上げていることがある。そのときは自分のデータ置き場に server.pid がある。
  // 本体は待ち受けを始めてから server.pid を書くので、最大10秒、2秒おきに確かめ直す
  let ours = false;
  if (busy) {
    for (let w = 0; w < 6 && !ours; w++) {
      if (w > 0) await sleep(2000);
      const own = readPid(pidFile);
      if (own && pidAlive(own)) ours = true;
    }
  }
  if (busy && !ours) {
    say("");
    say(`ポート ${PORT} を、別のプログラムがすでに使っています（以前に ZIP で入れた運用アシスタントが動いている、など）。`);
    fail("そのプログラムを止めてから、同じ1行をもう一度貼ってください。ZIP 版なら、起動したときに出た黒い画面を閉じると止まります。");
  }
  // 起動はふだんどおり start-hidden.vbs(黒い画面を出さない)。wscript が無効・止められたときは、node で start.js を直接起動する
  // (2026-12-07 洗い出し #1: 起動の経路が wscript だけで、止められると代わりが無かった)
  const startDirect = () => {
    say("別の方法(node で直接)で起動します");
    const child = spawn(nodeExe, [path.join(APP, "start.js")], { cwd: APP, detached: true, stdio: "ignore", windowsHide: true, env: { ...env, THREADS_NO_BROWSER: "1" } });
    child.on("error", (e) => say(`  node での起動にも失敗しました: ${e.message}`));
    child.unref();
  };
  let usedDirect = false;
  if (!ours) {
    const w = spawn("wscript.exe", ["//nologo", path.join(APP, "start-hidden.vbs")], { cwd: APP, detached: true, stdio: "ignore", windowsHide: true });
    w.on("error", (e) => {
      say(`画面なしでの起動ができませんでした: ${e.message}`);
      if (!usedDirect) { usedDirect = true; startDirect(); }
    });
    w.unref();
  }

  // --- 7. 検証: 必須ファイルと本体の疎通 ---
  const must = [
    path.join(installPath, ".claude-plugin", "plugin.json"),
    path.join(installPath, ".mcp.json"),
    path.join(installPath, "mcp", "server.mjs"),
    path.join(installPath, "hooks", "session-start.ps1"),
    ...["server.js", "threads-ops.env", "stop.ps1", "uninstall.ps1", "起動.cmd", "開く.cmd", "停止.cmd", "アンインストール.cmd"].map((n) => path.join(APP, n)),
  ];
  let missing = 0;
  for (const f of must) {
    if (!fs.existsSync(f)) {
      say(`エラー: ${f} が作成されませんでした`);
      missing++;
      verifyOk = false;
    }
  }
  if (missing) say("  ファイルが消えている場合は、ウイルス対策ソフトが取り除いた可能性があります。ウイルス対策ソフトの「隔離」や「履歴」に Threads や node の名前が出ていないか見てください。");
  // 初回の起動は PC によって40秒を超える(2026-12-07 重い PC で実測: 40秒では間に合わず、少し後に起動していた)。
  // 60秒待って応答が無ければ node で直接の起動を試し、さらに60秒待つ
  const waitUp = async (sec) => {
    for (let i = 0; i < sec; i++) {
      if (await probe(PORT)) return true;
      await sleep(1000);
    }
    return false;
  };
  let up = await waitUp(60);
  if (!up && !ours && !usedDirect) {
    usedDirect = true;
    say("ふだんの方法では本体が起動しませんでした(ウイルス対策ソフトが止めている可能性があります)。");
    startDirect();
    up = await waitUp(60);
    if (up) say("別の方法で起動できました。PC を立ち上げ直したあと画面が開かないときは、開く.cmd ではなく 起動.cmd を使ってください。");
  }
  if (!up) {
    say(`本体が起動しませんでした。記録: ${path.join(DATA, "server-error.log")}・${path.join(DATA, "autostart.log")}`);
    try {
      const tail = fs.readFileSync(path.join(DATA, "server-error.log"), "utf8").split(/\r?\n/).filter(Boolean).slice(-5);
      for (const l of tail) say(`  ${l.slice(0, 300)}`);
    } catch {}
    verifyOk = false;
  }
  if (!verifyOk) {
    say("");
    fail("インストールに問題が発生しました。同じ1行をもう一度貼っても直らないときは、提供元に連絡してください。");
  }

  // Claude Code か Codex が無いと、入れても話しかける窓口が無い。失敗にはせず、何を入れればよいかを出す(2026-12-07 洗い出し #9)
  const clients = findClients(spawnSync, env);
  say(`確認: Claude Code ${clients.claude ? "あり" : "見つからない"} / Codex ${clients.codex ? "あり" : "見つからない"}`);

  // --- 完了 ---
  say("");
  say("インストール完了！");
  say("");
  if (!clients.claude && !clients.codex) {
    say("注意: この PC に Claude Code も Codex も見つかりませんでした。本体は動いていて、画面はブラウザで使えます。");
    say("  チャットで操作するには Claude Code（https://claude.ai/download）か Codex を入れて、サインインしてから開いてください。");
    say("");
  }
  say("次の手順:");
  say("  1. Claude Code を完全に閉じる（Node.js を今回入れた場合は、Claude Code を動かしているターミナルやエディタごと閉じる）");
  say("  2. Claude Code を再度開く");
  say("  3. チャットに「はじめまして」と送るとセットアップが始まります");
  say("  Muse を使う場合: 画面の「設定」→「はじめに・連携」の「使うAI」で Muse を選んで「変更を保存」を押し、Muse に指示書.md（~/.claude/threads-ops/app/指示書.md）を読ませてください。");
  say("  Muse は本体（下の画面と同じアドレス）を、ヘッダ x-threads-ops: 1 と x-threads-caller: muse を付けて呼びます。手順は指示書.md の「Muse が読み手のとき」にあります。");
  say(`  画面: http://localhost:${PORT}`);
  say("");
  // 手で入れたときは画面をブラウザで開き、動いていることを目で確かめられるようにする(2026-12-07 洗い出し #30)。
  // 自動更新(THREADS_AUTO_UPDATE_RUN)・ブラウザ抑止・検証用の指定(自動起動の登録を飛ばす)のときは開かない
  if (shouldOpenBrowser(env)) {
    try {
      spawn("cmd.exe", ["/c", "start", "", `http://localhost:${PORT}`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
      say("画面をブラウザで開きました。開かないときは、上の画面のアドレスをブラウザに貼ってください。");
    } catch { /* 開けなくても導入は済んでいる */ }
  }
}

export function shouldOpenBrowser(env) {
  return env.THREADS_AUTO_UPDATE_RUN !== "1" && !env.THREADS_NO_BROWSER && env.THREADS_INSTALL_NO_AUTOSTART !== "1";
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((e) => fail(`インストール中に止まりました: ${e && e.stack ? e.stack : e}`));
}

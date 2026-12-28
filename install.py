#!/usr/bin/env python3
# Threads運用アシスタント プラグイン インストールスクリプト（Mac / Linux用）
# 使い方: Claude Code のチャットに以下をそのままコピペしてください
#
#   以下のURLからThreads運用アシスタントのインストールスクリプトを取得して、
#   内容を確認してから実行してください:
#   https://raw.githubusercontent.com/joshicrea/joshicrea-threads-ops/master/install.py
#
# やること: プラグインを ~/.claude/plugins/cache に置き、本体を ~/.claude/threads-ops/app に配置、
#           Node.js を確認し、ログイン時の自動起動（macOS は launchd、Linux は systemd --user）を登録し、本体を起動して疎通を確かめる。
# 検証用: 引数 --local-source <フォルダ> で GitHub からではなく手元のフォルダから入れる。
import sys, os, json, urllib.request, urllib.error, zipfile, shutil, tempfile, pathlib, datetime, subprocess, time, platform, signal
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

# 導入の記録: 画面に出た文言を ~/.claude/threads-ops/install.log にも残す(2026-12-07 洗い出し: 画面の写真しか原因を知る手段が無かった)
INSTALL_LOG = pathlib.Path.home() / ".claude" / "threads-ops" / "install.log"
class _Tee:
    def __init__(self, stream):
        self.stream = stream
        self.file = None
        try:
            INSTALL_LOG.parent.mkdir(parents=True, exist_ok=True)
            self.file = open(INSTALL_LOG, "a", encoding="utf-8")
        except OSError:
            self.file = None
    def write(self, text):
        self.stream.write(text)
        if self.file:
            try:
                self.file.write(text)
                self.file.flush()
            except OSError:
                pass
    def flush(self):
        self.stream.flush()
sys.stdout = _Tee(sys.stdout)
sys.stderr = _Tee(sys.stderr)
print(f"--- {datetime.datetime.now().isoformat(timespec='seconds')} python {platform.python_version()} / {platform.platform()} / 引数 {' '.join(sys.argv[1:]) or 'なし'}")

def _unexpected(exc_type, exc, tb):
    # 想定外の失敗でも、何が起きたかと記録の場所を出す(英語の長いエラーだけで終わらせない)
    import traceback
    print("".join(traceback.format_exception(exc_type, exc, tb)))
    print("インストールの途中で想定外のエラーが起きました。同じ1行をもう一度貼っても直らないときは、次のファイルを提供元に送ってください:")
    print(f"  {INSTALL_LOG}")
sys.excepthook = _unexpected

print()
print("Threads運用アシスタントをインストールしています...")
print()

REPO = "joshicrea/joshicrea-threads-ops"
KEY = "joshicrea-threads-ops@joshicrea"
HOME_DIR = pathlib.Path.home()
CLAUDE_DIR = HOME_DIR / ".claude"
PLUGINS_DIR = CLAUDE_DIR / "plugins"
CACHE_DIR = PLUGINS_DIR / "cache" / "joshicrea" / "joshicrea-threads-ops"
BASE_DIR = CLAUDE_DIR / "threads-ops"
APP_DIR = BASE_DIR / "app"
# 検証用: THREADS_PORT で本体のポートを変える（install.ps1 と同じ）。Codex の登録ブロックにも同じ値を入れる
_p = os.environ.get("THREADS_PORT", "")
PORT = _p if (_p.isascii() and _p.isdigit() and 2 <= len(_p) <= 5) else "4173"
DATA_DIR = BASE_DIR / "data"
for d in (CACHE_DIR, APP_DIR, DATA_DIR):
    d.mkdir(parents=True, exist_ok=True)
DATA_DIR.chmod(0o700)
# サロン版: --salon か環境変数 THREADS_SALON=1 で、データの置き場にサロン版の印を置く。印があると承認と予約は画面だけで行う。
# 印は更新しても残る。外すときは当社が手でファイルを消す。印が無い通常版では何も作らない
if "--salon" in sys.argv or os.environ.get("THREADS_SALON", "") == "1":
    (DATA_DIR / "salon-edition").touch(exist_ok=True)
    print("サロン版として設定しました。承認と予約は画面で行います。")

local_source = None
if "--local-source" in sys.argv:
    local_source = pathlib.Path(sys.argv[sys.argv.index("--local-source") + 1]).expanduser().resolve()
    if not (local_source / "server.js").exists():
        print(f"--local-source に server.js がありません: {local_source}")
        sys.exit(1)

EXCLUDE = {"data", ".git", "node_modules", "test", "Meta審査申請"}

# >>> 1行切り替え（0.4.4）: 旧ZIP版の自動停止と、旧データの自動引っ越し。ここから END までを関数にしてあり、試験はこの区間を取り出して実走する
import hashlib, json, re as _re2, socket
def listener_pids(port):
    pids = set()
    try:
        out = subprocess.run(["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"], capture_output=True, text=True, timeout=10).stdout
        pids |= {int(t) for t in out.split() if t.isdigit()}
    except Exception:
        pass
    if not pids and shutil.which("ss"):
        try:
            out = subprocess.run(["ss", "-ltnpH", f"sport = :{port}"], capture_output=True, text=True, timeout=10).stdout
            pids |= {int(m) for m in _re2.findall(r"pid=(\d+)", out)}
        except Exception:
            pass
    return pids

def proc_cmdline(pid):
    try:
        return subprocess.run(["ps", "-o", "command=", "-p", str(pid)], capture_output=True, text=True, timeout=10).stdout.strip()
    except Exception:
        return ""

def is_threads_node(cmd):
    # node で動く Threads 本体（server.js か start.js）だけを対象にする。ほかのプログラムは止めない
    parts = cmd.split()
    if not parts or os.path.basename(parts[0]) not in ("node", "nodejs"):
        return False
    return bool(_re2.search(r"(?:^|[\s/])(?:server|start)\.js(?:\s|$)", cmd))

def stop_pid_if_threads(pid):
    # server.pid の番号が別のプログラムに使い回されていたら止めない（node で動く server.js / start.js のときだけ SIGTERM）
    if not is_threads_node(proc_cmdline(pid)):
        return False
    try:
        os.kill(pid, signal.SIGTERM)
        return True
    except Exception:
        return False

def stop_legacy_listener(port):
    # ポートを塞いでいるのが全部 Threads 本体のときだけ止める。1つでも別のプログラムなら何も止めない（現行どおり案内して終わる）
    pids = {p for p in listener_pids(port) if p != os.getpid()}
    if not pids:
        return False
    if not all(is_threads_node(proc_cmdline(p)) for p in pids):
        return False
    for p in pids:
        try:
            os.kill(p, signal.SIGTERM)
        except Exception:
            pass
    for _ in range(8):
        time.sleep(1)
        if not port_in_use(port):
            break
    if port_in_use(port):
        for p in pids:
            try:
                os.kill(p, signal.SIGKILL)
            except Exception:
                pass
        time.sleep(2)
    print(f"動いていた旧版を自動で止めました（{len(pids)} 件）")
    return True

LEGACY_SKIP_DIRS = {"Library", ".claude", ".cache", "node_modules", ".git"}
# 景子さんのもう1つの口座。旧データの候補に入れず・読まず・複製せず・消さない。試験用の置き場(fixtures)も候補から外す(正本 150分岐手順 第1-1・第3節)
EXCLUDED_DIR_WORDS = ("keke.pharmacist", "fixtures")
LEGACY_FOUND = []    # find_legacy_db が見つけた「使える」候補(JSONとして読めて posts を持つもの)。呼ぶたびに作り直す
LEGACY_BROKEN = []   # 候補のうち JSON として読めなかった・posts が無く判別できなかったもの(分岐E)。呼ぶたびに作り直す
LEGACY_INCOMPLETE = []   # 探索が尽きなかった理由(時間切れ・読めない場所)。空でなければ「見つからなかった」を「無い」と読まない。呼ぶたびに作り直す
def _switch_stop(message):
    # 分岐E・Fで止めるときの共通の出口。先頭は必ず「[切り替え]」。何も書き換えずに終わる
    print("[切り替え] " + message)
    if globals().get("INSTALL_LOG"):  # 区間だけを取り出して動かす試験では未定義
        print(f"(この画面の記録: {globals()['INSTALL_LOG']})")
    sys.exit(1)

def _walk_bases(home, unreadable):
    # ホームの下。Library は除外するが、iCloud Drive(Library/Mobile Documents)は旧ZIPの置き場になりうるので、別に探す
    bases = [home]
    mobile = home / "Library" / "Mobile Documents"
    if mobile.is_dir():
        bases.append(mobile)
    for base in bases:
        for root, dirs, files in os.walk(base, onerror=unreadable.append):
            yield base, root, dirs, files

def find_legacy_db(home, data_dir, max_depth=8, budget_sec=60):
    # ホーム配下・深さ8まで。「_data の下にある db.json」のうち更新時刻が最新のもの。シンボリックリンクはたどらない
    # 深さの上限で打ち切った場所に threads か _data を含むときは、探索が尽きていない(見つからなくても「無い」と読まない)
    home = Path(home)
    best = None
    t0 = time.time()
    unreadable = []
    timed_out = False
    depth_cut = False
    del LEGACY_FOUND[:]
    del LEGACY_BROKEN[:]
    del LEGACY_INCOMPLETE[:]
    for base, root, dirs, files in _walk_bases(home, unreadable):
        rel = Path(root).relative_to(base)
        if len(rel.parts) < max_depth:
            dirs[:] = [d for d in dirs if d not in LEGACY_SKIP_DIRS and not any(w in d for w in EXCLUDED_DIR_WORDS)]
        else:
            if dirs and not depth_cut and any("threads" in x.lower() or x == "_data" for x in rel.parts):
                depth_cut = True
                LEGACY_INCOMPLETE.append(f"深さ {max_depth} より下に探せていない場所があります（例: {root}）")
            dirs[:] = []
        if time.time() - t0 > budget_sec:
            timed_out = True
            break
        if "db.json" in files and "_data" in rel.parts:
            p = Path(root) / "db.json"
            try:
                if Path(data_dir) in p.parents:
                    continue
                m = p.stat().st_mtime
                # 別のプログラムの _data/db.json(Jekyll・json-server 等)を拾わない: JSON として読めて posts を持つものだけ
                # 空ファイルも拾わない(空の _data/db.json だけで止まらない)
                if p.stat().st_size == 0:
                    continue
                body = json.loads(p.read_text(encoding="utf-8"))
                if not isinstance(body, dict) or "posts" not in body:
                    LEGACY_BROKEN.append(p)   # 判別できない中身(posts が無い)も黙って捨てない。別のプログラムのファイルか、以前の版のデータかを、人が見分ける
                    continue
            except (OSError, ValueError):
                LEGACY_BROKEN.append(p)   # 読めない・JSON として壊れている候補は黙って捨てない(分岐E: 呼び出し側が止める)
                continue
            LEGACY_FOUND.append((m, p))
            if best is None or m > best[0]:
                best = (m, p)
    if unreadable:
        LEGACY_INCOMPLETE.append(f"読めない場所 {len(unreadable)} か所")
        print(f"注意: 読めないフォルダが {len(unreadable)} か所あり、旧データの探索から外れました（Mac は「ターミナル」にフォルダへのアクセスを許可すると探せます）")
    if timed_out:
        LEGACY_INCOMPLETE.append(f"{budget_sec} 秒で時間切れ")
        print(f"注意: 旧データの探索が {budget_sec} 秒で打ち切られました。見つからなかった場合も、旧データが無いとは限りません")
    return best[1] if best else None

def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def db_summary(path):
    # 件数と有無だけ(引っ越しの前後の照合用)。トークン・許可キー等の値は保持せず、表示もしない
    body = json.loads(Path(path).read_text(encoding="utf-8"))
    out = {}
    for k, v in body.items():
        if isinstance(v, list):
            out[k] = len(v)
        elif isinstance(v, dict):
            out[k] = "項目%d" % len(v)
        else:
            out[k] = "有" if v not in (None, "", 0, False) else "無"
    posts = body.get("posts")
    if isinstance(posts, list):
        c = {}
        for p in posts:
            s = str(p.get("status")) if isinstance(p, dict) else "?"
            c[s] = c.get(s, 0) + 1
        out["_状態別"] = sorted(c.items())
    return out

def _broken_legacy_stop():
    _switch_stop(f"以前の版のデータの候補が JSON として読めませんでした（{len(LEGACY_BROKEN)} か所・例: {LEGACY_BROKEN[0]}）。どれも消したり書き換えたりしていません。この画面の文言をそのまま運営へ送ってください。")

def _incomplete_stop():
    # 旧データが見つからなかったが、探索が尽きていない(時間切れ・読めない場所)とき。「無い」と読んで新規で進むと、次回から新しい置き場が「有る」になり、旧データは二度と拾われない
    _switch_stop("旧データを探しきれませんでした（" + "・".join(LEGACY_INCOMPLETE) + "）。旧データが探せなかった場所にあるかもしれないため、新規としては進めずに止めます。データには何も書いていません（db.json も作っていません）。Mac は「ターミナル」にフォルダ（デスクトップ・書類・ダウンロード）へのアクセスを許可してから、同じ1行をもう一度貼ってください。以前の版（ZIP で受け取った版）を一度も使っていない場合は、探さずに進む次の1行を貼ってください: curl -fsSL https://raw.githubusercontent.com/joshicrea/joshicrea-threads-ops/master/install.py -o /tmp/threads-install.py && python3 /tmp/threads-install.py --keep-current-data 　それでも止まるときは、この画面の文言をそのまま運営へ送ってください。")

MIGRATED_MARKER = "migrated-from.sha256"   # 引き継いだ旧データの SHA256 を1行ずつ残す(データ置き場の中)。複製方式で旧データの原本が残るため、同じ1行の再実行を見分ける
def _has_posts(dst):
    try:
        b = json.loads(Path(dst).read_text(encoding="utf-8"))
        return isinstance(b, dict) and isinstance(b.get("posts"), list) and len(b["posts"]) > 0
    except (OSError, ValueError):
        return False

def _already_migrated(data_dir, old):
    try:
        return _sha256(old) in (Path(data_dir) / MIGRATED_MARKER).read_text(encoding="utf-8").split()
    except OSError:
        return False

def migrate_legacy_data(home, data_dir, keep_current=False):
    # 新しい置き場に db.json が無い(または空)ときだけ、旧データの db.json を複製する。あるときは絶対に上書きしない。中身と値は表示しない
    dst = Path(data_dir) / "db.json"
    if dst.exists() and dst.stat().st_size > 0:
        # 新しい置き場に有効な db.json が有るとき: ここでは探さず止まらない(止まる判定は stop_if_both_present の1か所だけ。2回探すと、1回目の見落としの後に差し替え済みの状態で止まる)
        print("[分岐 A] 新しい置き場にデータが既にあるため、旧データの引っ越しは行いません（上書きしません）")
        return "kept"
    src = find_legacy_db(home, data_dir)
    if LEGACY_BROKEN:
        _broken_legacy_stop()
    if not src and LEGACY_INCOMPLETE and not keep_current:
        _incomplete_stop()
    if not src:
        print("[分岐 D] 新規適用・データなし。旧データは見つかりませんでした（探した範囲: ホームの下の「_data」フォルダ内・深さ5まで。keke.pharmacist と fixtures は対象外）。許可キーは未設定です（この手順では作らず、探しません）。新規として進めます")
        return "none"
    for m_, p_ in sorted(LEGACY_FOUND, key=lambda t: -t[0]):
        print(f"旧データの候補: {p_} / {p_.stat().st_size} バイト / 更新 {time.strftime('%Y-%m-%d %H:%M', time.localtime(m_))} / ハッシュ先頭16桁 {_sha256(p_)[:16]}")
    branch = "C" if len(LEGACY_FOUND) > 1 else "B"
    before = db_summary(src)
    bak = Path(data_dir).parent / ("db-backup-" + time.strftime("%Y%m%d-%H%M%S") + ".json")   # 切り戻し専用の控え(データ置き場の外・原本は消さない)
    shutil.copyfile(src, bak)
    bak.chmod(0o600)
    tmp = Path(data_dir) / "db.json.migrating"
    shutil.copyfile(src, tmp)
    if _sha256(src) != _sha256(tmp):
        tmp.unlink(missing_ok=True)
        _switch_stop(f"旧データのコピーが一致しなかったため、引っ越しを取り消しました（コピー元: {src} / ファイル 1 件 / ハッシュ一致 いいえ）。同じ1行をもう一度貼ってください")
    after = db_summary(tmp)
    if after != before:
        tmp.unlink(missing_ok=True)
        _switch_stop(f"引っ越しの前後で件数が一致しなかったため、引っ越しを取り消しました（コピー元: {src}）。どちらのデータも消したり書き換えたりしていません。この画面の文言をそのまま運営へ送ってください。")
    if dst.exists() and dst.stat().st_size > 0:
        tmp.unlink(missing_ok=True)
        print("新しい置き場にデータが先に作られたため、引っ越しは行いません（上書きしません）")
        return "kept"
    os.replace(tmp, dst)
    dst.chmod(0o600)
    with open(Path(data_dir) / MIGRATED_MARKER, "a", encoding="utf-8") as mf:
        mf.write(_sha256(src) + "\n")   # 同じ1行の再実行で「新旧そろい」と取り違えて毎回止まらないための記録(値は入っていない・ハッシュだけ)
    more = f" / ほかの候補 {len(LEGACY_FOUND) - 1} 件には触れていません" if branch == "C" else ""
    print(f"[分岐 {branch}] 旧データを引き継ぎました（コピー元: {src} / 控え: {bak} / ファイル 1 件 / ハッシュ一致 はい / 件数の照合 一致{more}）")
    print(f"件数（値は表示しません）: {before}")
    return "migrated"

def stop_if_both_present(home, data_dir, keep_current=False):
    # 新旧のデータがそろっているときは、何も変更しないうちに止まる(本体の差し替え・旧本体の停止より前に1回だけ呼ぶ)。
    # 運営と確認して今のデータを使い続けると決まった人は --keep-current-data を付けて先へ進む(このとき旧データには触らない)
    if keep_current:
        return None
    dst = Path(data_dir) / "db.json"
    present = dst.exists() and dst.stat().st_size > 0   # 空ファイルは「ある」と数えない
    if present:
        try:
            json.loads(dst.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            _switch_stop(f"今使っているデータ（{dst}）が JSON として読めません。消したり書き換えたりしていません。この時点では、インストールは何も変更していません。この画面の文言をそのまま運営へ送ってください。")
    # 新しい置き場にデータが有るときの探索は5秒まで(見落としても新しいデータを使って続く・上書きしない)。無いときは、本体の入れ替えの前に全部判定する(60秒)
    # 「新しいデータが有る」と数えるのは、投稿が1件以上ある、または旧データの引き継ぎ記録がある場合だけ。投稿が空の骨組み(失敗した版・分岐Dで一度起動した後など)は、無いのと同じに厳しく判定する
    has_data = present and (_has_posts(dst) or (Path(data_dir) / MIGRATED_MARKER).exists())
    old = find_legacy_db(home, data_dir, budget_sec=5 if has_data else 60)
    if LEGACY_BROKEN and not has_data:
        _broken_legacy_stop()
    if not has_data and not old and LEGACY_INCOMPLETE and not keep_current:
        _incomplete_stop()
    if present and old:
        if _already_migrated(data_dir, old):
            print("[分岐 A] 以前の版のデータは、すでに今のデータへ引き継ぎ済みです（同じ内容）。続けます")
            return None
        st = dst.stat()
        _switch_stop(f"今使っているデータ（{st.st_size} バイト・更新 {time.strftime('%Y-%m-%d %H:%M', time.localtime(st.st_mtime))}）があり、以前の版のデータも {old} に見つかりました。どちらも消したり書き換えたりしていません。この時点では、インストールは何も変更していません（今動いている本体もそのままです）。どちらのデータを使うか運営が確認しますので、この画面の文言をそのまま運営へ送ってください。")
    return None

def port_in_use(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s_:
        s_.settimeout(1)
        return s_.connect_ex(("127.0.0.1", port)) == 0

def stop_if_port_busy(port=4173, wait=5):
    # 分岐F: ポートを別のプログラムが使っていたら止める。旧ZIP版(node の server.js / start.js)だけは自動で止めて続行する。別のプログラムには触れない
    busy = port_in_use(port)
    for _ in range(wait):
        if not busy:
            break
        time.sleep(1)
        busy = port_in_use(port)
    if busy and stop_legacy_listener(port):
        busy = port_in_use(port)
    if busy:
        _switch_stop(f"ポート {port} を、別のプログラムがすでに使っています（以前に ZIP で入れた運用アシスタントが動いている、など）。そのプログラムを止めてから、同じ1行をもう一度貼ってください。ZIP 版なら、起動したときに出た画面を閉じると止まります。")
# <<< END 1行切り替え

KEEP_CURRENT_DATA = "--keep-current-data" in sys.argv
stop_if_both_present(HOME_DIR, DATA_DIR, keep_current=KEEP_CURRENT_DATA)

# --- 1. プラグイン本体を取得 ---
if local_source:
    short_sha = "local-" + datetime.datetime.now().strftime("%Y%m%d%H%M%S")
    full_sha = short_sha
    install_path = CACHE_DIR / short_sha
    install_path.mkdir(parents=True, exist_ok=True)
    for item in local_source.iterdir():
        if item.name in EXCLUDE:
            continue
        dst = install_path / item.name
        if item.is_dir():
            shutil.copytree(item, dst, dirs_exist_ok=True)
        else:
            shutil.copy2(item, dst)
    print(f"手元のフォルダから配置しました ({short_sha})")
else:
    try:
        req = urllib.request.Request(f"https://api.github.com/repos/{REPO}/commits/master", headers={"User-Agent": "joshicrea-install"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            full_sha = json.loads(resp.read().decode("utf-8"))["sha"]
        short_sha = full_sha[:12]
    except Exception as e:
        # 版番号の取得(GitHub API)は回数制限や会社の通信制限で失敗することがある。本体の取得(ZIP)は別の入口なので、そちらで続ける
        print(f"版番号を確かめられませんでした（{e}）。そのまま取得を続けます")
        short_sha = "zip-" + datetime.datetime.now().strftime("%Y%m%d%H%M%S")
        full_sha = short_sha
    install_path = CACHE_DIR / short_sha
    if install_path.exists():
        print(f"すでに最新版がインストールされています ({short_sha})")
    else:
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="joshicrea-threads-ops-"))
        zip_path = tmp / "repo.zip"
        try:
            urllib.request.urlretrieve(f"https://github.com/{REPO}/archive/refs/heads/master.zip", zip_path)
        except Exception as e:
            print(f"ダウンロードに失敗しました: {e}")
            if "CERTIFICATE_VERIFY_FAILED" in str(e):
                print("Python の証明書が入っていません。Finder で「アプリケーション」→「Python 3.x」を開き、「Install Certificates.command」をダブルクリックしてから、同じ1行をもう一度貼ってください。")
            elif "403" in str(e) or "429" in str(e):
                print("GitHub から一時的に断られました。30分ほどおいてから、同じ1行をもう一度貼ってください。")
            else:
                print("インターネットにつながっているか確かめて、同じ1行をもう一度貼ってください。会社の回線では GitHub への接続が止められていることがあります。")
            print(f"直らないときは、次のファイルを提供元に送ってください: {INSTALL_LOG}")
            sys.exit(1)
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(tmp)
        extracted = next(p for p in tmp.iterdir() if p.is_dir())
        shutil.move(str(extracted), str(install_path))
        shutil.rmtree(tmp, ignore_errors=True)
        for junk in EXCLUDE:
            shutil.rmtree(install_path / junk, ignore_errors=True)
        print(f"ダウンロード完了 ({short_sha})")

# zip 展開では実行ビットが落ちるので、フックに付け直す（付いていないと SessionStart が Permission denied で死ぬ）
for rel in ("hooks/run-hook.cmd", "hooks/session-start"):
    p = install_path / rel
    if p.exists():
        p.chmod(0o755)

# 古いキャッシュは最新2世代だけ残す
versions = sorted([p for p in CACHE_DIR.iterdir() if p.is_dir()], key=lambda p: p.stat().st_mtime, reverse=True)
for old in versions[2:]:
    shutil.rmtree(old, ignore_errors=True)

# --- 2. installed_plugins.json ---
INSTALLED_JSON = PLUGINS_DIR / "installed_plugins.json"
installed = {"version": 2, "plugins": {}}
if INSTALLED_JSON.exists():
    try:
        installed = json.loads(INSTALLED_JSON.read_text(encoding="utf-8"))
    except Exception as e:
        # 壊れたファイルを空で上書きすると、他のプラグインの登録が消える。止めて直し方を伝える
        print(f"{INSTALLED_JSON} が読めないため、上書きせずに止めました（{e}）。このファイルを直すか、提供元に連絡してください。")
        sys.exit(1)
now = datetime.datetime.now().astimezone().isoformat()
installed.setdefault("plugins", {})[KEY] = [{
    "scope": "user", "installPath": str(install_path), "version": short_sha,
    "installedAt": now, "lastUpdated": now, "gitCommitSha": full_sha
}]
INSTALLED_JSON.write_text(json.dumps(installed, indent=2, ensure_ascii=False), encoding="utf-8")

# --- 3. settings.json の enabledPlugins ---
SETTINGS_JSON = CLAUDE_DIR / "settings.json"
settings = {}
if SETTINGS_JSON.exists():
    try:
        settings = json.loads(SETTINGS_JSON.read_text(encoding="utf-8"))
    except Exception as e:
        # Claude Code の設定が壊れているときに空で上書きすると、利用者の設定がすべて消える。止める
        print(f"{SETTINGS_JSON} が読めないため、上書きせずに止めました（{e}）。このファイルを直すか、提供元に連絡してください。")
        sys.exit(1)
settings.setdefault("enabledPlugins", {})[KEY] = True
# plugin auto-update is off by default for third-party marketplaces; installer enables it so recipients are not left on old versions
_market_entry = settings.setdefault("extraKnownMarketplaces", {}).setdefault("joshicrea", {})
_market_entry.setdefault("source", {"source": "directory", "path": str(BASE_DIR / "marketplace")})
_market_entry["autoUpdate"] = True
SETTINGS_JSON.write_text(json.dumps(settings, indent=2, ensure_ascii=False), encoding="utf-8")

# --- 3-B. マーケットプレイス joshicrea を登録 ---
# Claude Code は、プラグインの属するマーケットプレイスが known_marketplaces.json に無いと
# 「Marketplace joshicrea not found」で読み込まない（まっさらな環境で実測）。
# すでに joshicrea がフォルダ型で登録されている（AI秘書など）なら、そのフォルダの一覧に1行足すだけにして、他の行は触らない
def read_json_or_stop(path, what):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as e:
        print(f"{path} が読めないため、上書きせずに止めました（{e}）。{what}")
        sys.exit(1)

KNOWN_JSON = PLUGINS_DIR / "known_marketplaces.json"
known = read_json_or_stop(KNOWN_JSON, "このファイルを直すか、提供元に連絡してください。") if KNOWN_JSON.exists() else {}
market_dir = BASE_DIR / "marketplace"
current = known.get("joshicrea")
if current:
    if (current.get("source") or {}).get("source") not in (None, "directory"):
        print("マーケットプレイス joshicrea が別の形で登録されているため、変更せずに止めました。提供元に連絡してください。")
        sys.exit(1)
    loc = current.get("installLocation")
    if loc and (Path(loc) / ".claude-plugin" / "marketplace.json").exists():
        market_dir = Path(loc)
manifest_path = market_dir / ".claude-plugin" / "marketplace.json"
if manifest_path.exists():
    manifest = read_json_or_stop(manifest_path, "提供元に連絡してください。")
else:
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest = {
        "$schema": "https://anthropic.com/claude-code/marketplace.schema.json",
        "name": "joshicrea", "description": "JoshiCrea plugins",
        "owner": {"name": "JoshiCrea", "email": "info@joshicrea.com"}, "plugins": [],
    }
manifest["plugins"] = [p for p in manifest.get("plugins") or [] if p.get("name") != "joshicrea-threads-ops"] + [{
    "name": "joshicrea-threads-ops",
    "description": "Threads運用アシスタント。投稿案づくり・承認・予約投稿・返信の下書きまで、Claude Code から操作する",
    "author": {"name": "JoshiCrea", "email": "info@joshicrea.com"},
    "category": "productivity",
    "source": {"source": "url", "url": f"https://github.com/{REPO}.git"},
}]
manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
known["joshicrea"] = {
    "source": {"source": "directory", "path": str(market_dir)},
    "installLocation": str(market_dir),
    "autoUpdate": True,
    "lastUpdated": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
}
KNOWN_JSON.write_text(json.dumps(known, indent=2, ensure_ascii=False), encoding="utf-8")
print("プラグインを登録しました")

# --- 4. Node.js ---
def node_major():
    try:
        out = subprocess.run(["node", "-v"], capture_output=True, text=True, timeout=10).stdout.strip()
        return int(out.lstrip("v").split(".")[0])
    except Exception:
        return 0

if node_major() < 20:
    if platform.system() == "Darwin" and shutil.which("brew"):
        print("Node.js を入れています（Homebrew）。数分かかります...")
        subprocess.run(["brew", "install", "node"], check=False)
    if node_major() < 20:
        print("Node.js 20 以上が必要です。https://nodejs.org から LTS 版を入れてから、もう一度実行してください。")
        sys.exit(1)
print(f"Node.js: v{node_major()}")
node_path = shutil.which("node")
# プラグインの MCP は PATH に頼らず node のフルパスで起動する（GUI から起動した Claude Code は PATH が狭い）
mcp_json = install_path / ".mcp.json"
if node_path and mcp_json.exists():
    try:
        mcp = json.loads(mcp_json.read_text(encoding="utf-8"))
        mcp["mcpServers"]["threads-ops"]["command"] = node_path
        mcp_json.write_text(json.dumps(mcp, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    except Exception as e:
        print(f"注意: .mcp.json の書き換えに失敗しました。PATH の node で起動します: {e}")

# Codex（~/.codex がある PC だけ）にも同じ MCP を登録する。Claude Code と Codex のどちらからでも操作できるようにする。
# 既存の登録は置き換える（更新で二重にならない）。書き換え前の config.toml は .bak-threads-ops に控える
def register_codex(home, node_exe, mcp_script, data_dir):
    import re as _re
    codex_dir = Path(home) / ".codex"
    if not node_exe or not codex_dir.is_dir():
        print("Codex が見つからないため、Codex への登録は飛ばしました（入れたあとにもう一度このスクリプトを実行すると登録されます）")
        return False
    toml = codex_dir / "config.toml"
    old = toml.read_text(encoding="utf-8") if toml.exists() else ""
    if toml.exists():
        shutil.copy2(toml, str(toml) + ".bak-threads-ops")
    block = f'[mcp_servers.threads-ops]\ncommand = "{Path(node_exe).as_posix()}"\nargs = ["{Path(mcp_script).as_posix()}"]\n\n[mcp_servers.threads-ops.env]\nTHREADS_DATA_DIR = "{Path(data_dir).as_posix()}"\nPORT = "{PORT}"\n'
    clean = _re.sub(r"(?ms)^\[mcp_servers\.threads-ops(\.env)?\][^\r\n]*\r?\n.*?(?=^\[|^#|\Z)", "", old)
    toml.write_text((clean.rstrip() + "\n\n" + block) if clean.strip() else block, encoding="utf-8")
    print(f"Codex にも登録しました: {toml}（Codex を開き直すと使えます）")
    return True

try:
    register_codex(Path.home(), node_path, install_path / "mcp" / "server.mjs", DATA_DIR)
except Exception as e:
    print(f"注意: Codex への登録に失敗しました（Claude Code の方は使えます）: {e}")

# --- 5. 本体を安定した場所へ配置。データは別フォルダ ---
# start.js は最後に写す(自動更新の途中で止まったとき、前の版の start.js が残って控えから戻せるように)
for name in ["server.js", "research.js", "license.js", "license_public.pem", "patterns", "watchdog.js", "updater.js", "package.json", "public", "README.md", "relay", "uninstall.py", "アンインストール.md", "指示書.md", "skills", "start.js"]:
    src = install_path / name
    if not src.exists():
        continue
    dst = APP_DIR / name
    if dst.is_dir():
        shutil.rmtree(dst)
    elif dst.exists():
        dst.unlink()
    if src.is_dir():
        shutil.copytree(src, dst)
    else:
        shutil.copy2(src, dst)
(APP_DIR / "threads-ops.env").write_text(f"# Threads運用アシスタントの起動設定。install.py が作成。ブラウザ抑止は launchd/systemd 側で渡す（起動.command では開きたい）\nTHREADS_DATA_DIR={DATA_DIR}\n", encoding="utf-8")
start_sh = APP_DIR / "起動.command"
start_sh.write_text(f'#!/bin/bash\ncd "{APP_DIR}"\nTHREADS_NO_BROWSER= "{node_path}" start.js\n', encoding="utf-8")
start_sh.chmod(0o755)
stop_sh = APP_DIR / "停止.command"
stop_sh.write_text(f'#!/bin/bash\n# 見張り役が起こし直さないための印。本体が次に起動したとき start.js が消す\ntouch "{DATA_DIR}/watchdog.stopped"\nif [ -f "{DATA_DIR}/server.pid" ]; then kill "$(cat "{DATA_DIR}/server.pid")" && echo "止めました"; else echo "起動していません"; fi\n', encoding="utf-8")
stop_sh.chmod(0o755)
uninst_sh = APP_DIR / "アンインストール.command"
uninst_sh.write_text(f'#!/bin/bash\n"{sys.executable}" "{APP_DIR}/uninstall.py"\n', encoding="utf-8")
uninst_sh.chmod(0o755)
print(f"本体を配置しました: {APP_DIR}")

# 更新のとき: 旧版のプロセスが残っていると server.js を差し替えても新版にならない
pid_file = DATA_DIR / "server.pid"
if pid_file.exists():
    try:
        if stop_pid_if_threads(int(pid_file.read_text().strip())):
            time.sleep(2)
            print("動いていた旧版を止めました")
    except Exception:
        pass
    pid_file.unlink(missing_ok=True)

# 起動の前に、ポート 4173 を別の本体が使っていないか確かめる（以前に ZIP で入れた版が動いていると、
# 新版は起動できず、古い版の応答を見て成功と出てしまう）。自分の旧版は上で止めたので、待ち受けが残っていれば他人
stop_if_port_busy(4173)   # 旧ZIP版（node の server.js / start.js）なら自動で止めて続行。別のプログラムなら止めず「[切り替え]」で始まる案内で終わる（関数は上の区間にある）

# 旧版を止めた後・新版を起動する前に、旧データを引き継ぐ（新しい置き場に db.json が無いときだけ。あれば上書きしない）
migrate_legacy_data(HOME_DIR, DATA_DIR, keep_current=KEEP_CURRENT_DATA)

# --- 6. ログイン時の自動起動 ---
log_path = DATA_DIR / "autostart.log"
if platform.system() == "Darwin":
    plist_dir = HOME_DIR / "Library" / "LaunchAgents"
    plist_dir.mkdir(parents=True, exist_ok=True)
    plist = plist_dir / "com.joshicrea.threads-ops.plist"
    plist.write_text(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.joshicrea.threads-ops</string>
  <key>ProgramArguments</key><array><string>{node_path}</string><string>{APP_DIR}/start.js</string></array>
  <key>WorkingDirectory</key><string>{APP_DIR}</string>
  <key>EnvironmentVariables</key><dict><key>THREADS_NO_BROWSER</key><string>1</string><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:{HOME_DIR}/.local/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>{log_path}</string>
  <key>StandardErrorPath</key><string>{log_path}</string>
</dict></plist>
""", encoding="utf-8")
    subprocess.run(["launchctl", "unload", str(plist)], capture_output=True)
    _load = subprocess.run(["launchctl", "load", str(plist)], capture_output=True, text=True)
    if "com.joshicrea.threads-ops\n" in subprocess.run(["launchctl", "list"], capture_output=True, text=True).stdout.replace("\t", "\n") + "\n":
        print("自動起動を登録しました（launchd）")
    else:
        # 書いただけで「登録しました」と出さない。macOS の「ログイン項目」でバックグラウンドの実行を切っていると入らない
        print("注意: 自動起動の登録を確認できませんでした（" + ((_load.stderr or _load.stdout or "").strip()[:200] or "理由の表示なし") + "）。")
        print("「システム設定」→「一般」→「ログイン項目」で、node（または ターミナル）のバックグラウンドでの実行を許可してから、同じ1行をもう一度貼ってください。")
    # 見張り役: 5分ごとに本体の様子を見る別ジョブ。本体が固まって応答しなくなったとき（launchd の KeepAlive は異常終了しか拾えない）、
    # 応答なしが2回続いたら launchctl kickstart で起こし直す。起こし直しはシェルを通さず、実行ファイルと引数の配列で渡す
    wd_plist = plist_dir / "com.joshicrea.threads-ops-watchdog.plist"
    # plist は文字列を手で組まず plistlib で書く（パスに & や < が入っても壊れない）。ユーザー番号は焼き込まず、見張り役が実行時に {uid} を置き換える。
    # 待ち受けが無いときは動いていれば何もしない起こし方（-k なし）、固まっているときだけ -k で殺して起こす
    import plistlib
    _label = "com.joshicrea.threads-ops"
    wd_plist.write_bytes(plistlib.dumps({
        "Label": "com.joshicrea.threads-ops-watchdog",
        "ProgramArguments": [str(node_path), f"{APP_DIR}/watchdog.js"],
        "WorkingDirectory": str(APP_DIR),
        "EnvironmentVariables": {
            "THREADS_DATA_DIR": str(DATA_DIR),
            "WATCHDOG_RESTART_BIN": "/bin/launchctl",
            "WATCHDOG_RESTART_ARGS": json.dumps(["kickstart", f"gui/{{uid}}/{_label}"]),
            "WATCHDOG_RESTART_ARGS_HUNG": json.dumps(["kickstart", "-k", f"gui/{{uid}}/{_label}"]),
        },
        "StartInterval": 300,
        "StandardOutPath": f"{DATA_DIR}/watchdog.out.log",
        "StandardErrorPath": f"{DATA_DIR}/watchdog.out.log",
    }))
    subprocess.run(["launchctl", "unload", str(wd_plist)], capture_output=True)
    subprocess.run(["launchctl", "load", str(wd_plist)], capture_output=True)
    # 登録できたかを launchctl の一覧で確かめてから知らせる（書いただけで「登録しました」と出さない）
    _listed = subprocess.run(["launchctl", "list"], capture_output=True, text=True).stdout
    if "com.joshicrea.threads-ops-watchdog" in _listed:
        print("見張り役を登録しました（5分ごとに本体の様子を見て、固まっていれば起こし直します）")
    else:
        print("注意: 見張り役の登録を確認できませんでした。本体は使えますが、固まったときの自動の起こし直しは効きません。運営へこの画面の文言をそのまま送ってください。")
else:
    unit_dir = HOME_DIR / ".config" / "systemd" / "user"
    unit_dir.mkdir(parents=True, exist_ok=True)
    (unit_dir / "threads-ops.service").write_text(f"""[Unit]
Description=Threads Ops Assistant
After=network-online.target

[Service]
WorkingDirectory={APP_DIR}
Environment=THREADS_NO_BROWSER=1
ExecStart={node_path} {APP_DIR}/start.js
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
""", encoding="utf-8")
    subprocess.run(["systemctl", "--user", "daemon-reload"], capture_output=True)
    subprocess.run(["systemctl", "--user", "enable", "threads-ops"], capture_output=True)
    subprocess.run(["systemctl", "--user", "restart", "threads-ops"], capture_output=True)
    print("自動起動を登録しました（systemd --user）")

# --- 7. 検証: 必須ファイルと本体の疎通 ---
ok = True
for f in [install_path / ".claude-plugin" / "plugin.json", install_path / ".mcp.json", install_path / "mcp" / "server.mjs", install_path / "hooks" / "session-start", APP_DIR / "server.js", APP_DIR / "threads-ops.env"]:
    if not f.exists():
        print(f"エラー: {f} が作成されませんでした")
        ok = False

def server_up():
    try:
        req = urllib.request.Request("http://127.0.0.1:4173/api/state", headers={"x-threads-ops": "1"})
        with urllib.request.urlopen(req, timeout=2):
            return True
    except urllib.error.HTTPError as e:
        return e.code == 401
    except Exception:
        return False

up = False
for _ in range(40):
    # 応答したのが今入れた本体か（自分のデータ置き場に server.pid がある）も確かめる
    if server_up() and (DATA_DIR / "server.pid").exists():
        up = True
        break
    time.sleep(1)
if not up:
    print(f"本体が起動しませんでした。{log_path} と {DATA_DIR}/server-error.log を確認してください。")
    ok = False
if not ok:
    print()
    print("インストールに問題が発生しました。もう一度試してください。")
    sys.exit(1)

print()
print("インストール完了！")
print()
print("次の手順:")
print("  1. Claude Code を完全に閉じる（Node.js を今回入れた場合は、Claude Code を動かしているターミナルやエディタごと閉じる）")
print("  2. Claude Code を再度開く")
print("  3. チャットに「はじめまして」と送るとセットアップが始まります")
print("  Muse を使う場合: 画面の設定「AIプロバイダ」で Muse を選んで保存し、Muse に指示書.md（~/.claude/threads-ops/app/指示書.md）を読ませてください。")
print("  Muse は本体（下の画面と同じアドレス）を、ヘッダ x-threads-ops: 1 と x-threads-caller: muse を付けて呼びます。手順は指示書.md の「Muse が読み手のとき」にあります。")
print("  画面: http://localhost:4173")
print()

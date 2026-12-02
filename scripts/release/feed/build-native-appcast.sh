#!/usr/bin/env bash
# Prepare read-only update inputs during DMG notarization, then sign the final archives.
set -euo pipefail
PHASE="${1:?expected prepare or generate}"
case "$PHASE" in prepare|generate) ;; *) exit 2 ;; esac
APP="${CHAMBER_NATIVE_APP_PATH:-macos/release/dsh-chamber.app}"
PREPARE_STARTED=$SECONDS
DELTA_CACHE_HOME="${RUNNER_TEMP:-/tmp}/sparkle-cache-home"
SIGNING_BASELINE="${RUNNER_TEMP:-/tmp}/chamber-sparkle-signing-baseline.zip"
BASE="macos/release/dsh-chamber-${VERSION}-macos-arm64"
ZIP="${BASE}.zip"
# 每通道独立的 feed/收件目录/上传面（见步骤头注释）。
if [[ "$VERSION" == *-* ]]; then
  CHANNEL="beta"
  APPCAST="appcast-swift-beta.xml"
  ROLLING_TAG="${SPARKLE_BETA_ROLLING_TAG}"
  STAGE_DIR="/tmp/appcast-in-beta"
  # beta feed 保留最近 3 条（滚动 release 保留全部历史 zip，条目逐条可下载）
  MAX_VERSIONS=3
else
  CHANNEL="stable"
  APPCAST="appcast-swift.xml"
  ROLLING_TAG=""
  STAGE_DIR="/tmp/appcast-in-stable"
  # stable feed 只保留当前条目：历史 zip 只作为 delta 基线，不进 feed，
  # 否则条目会引用 releases/latest/download/<旧 zip> 这类死链。
  # 注意 --maximum-versions 按 **branch point**（最低系统/硬件需求）计：若将来抬高
  # LSMinimumSystemVersion，历史 zip 会成为另一个 branch、feed 出现第二个条目 →
  # --single-item 会红。staging 会按 baseline_can_use_delta 跳过与当前
  # app 不同 branch 的历史包（loud notice），所以单条目契约在抬高最低系统版本后
  # 仍然成立；真要跨 branch 发布时必须先裁决 feed 形状，而不是让死链静默上线。
  MAX_VERSIONS=1
fi
# 默认对同通道的两个历史版本生成增量。上限与 Sparkle 的 --maximum-deltas 一致。
DELTA_SOURCES="${SPARKLE_DELTA_SOURCES:-2}"
if ! [[ "$DELTA_SOURCES" =~ ^[1-5]$ ]]; then
  echo "::error::SPARKLE_DELTA_SOURCES must be 1..5 (got ${DELTA_SOURCES})"
  exit 1
fi

# 从**主 app 自己**的 Info.plist 取一个字符串字段（真实包里还有 Sparkle.framework/Updater.app
# 与 XPCServices/*.xpc 的嵌套 Contents/Info.plist，通配把它们一起拼进 stdout 会误判）。
# plutil 归一化后取值：XML 与 binary plist 都支持。
plist_field() {
  local zip="$1" key="$2" member="" value=""
  member="$(unzip -Z1 "$zip" 2>/dev/null | grep -E '^[^/]+\.app/Contents/Info\.plist$' | head -n 1 || true)"
  [[ -n "$member" ]] || member="$(unzip -Z1 "$zip" 2>/dev/null | grep -E '^Contents/Info\.plist$' | head -n 1 || true)"
  [[ -n "$member" ]] || return 1
  value="$(unzip -p "$zip" "$member" 2>/dev/null | plutil -convert xml1 -o - -- - 2>/dev/null \
    | tr -d '\n\t ' | sed -n "s/.*<key>${key}<\/key><string>\([^<]*\)<\/string>.*/\1/p")"
  [[ -n "$value" ]] || return 1
  printf '%s' "$value"
}

release_assets() {
  gh release view "$1" --repo "$GITHUB_REPOSITORY" --json assets \
    --jq '.assets[] | [.name, (.digest // "")] | @tsv'
}

download_history_archive() {
  local tag="$1" name="$2" assets="$3" digest=""
  if [[ -s "$SIGNING_BASELINE" && -s "$SIGNING_BASELINE.sha256" ]]; then
    digest="$(awk -F '\t' -v name="$name" '$1 == name {print $2}' <<<"$assets")"
    if [[ "$digest" == "$(cat "$SIGNING_BASELINE.sha256")" ]] && cp -c "$SIGNING_BASELINE" "$STAGE_DIR/$name"; then
      echo "reused prefetched archive $tag/$name (published SHA-256 matched)"
      return 0
    fi
  fi
  gh release download "$tag" --repo "$GITHUB_REPOSITORY" --pattern "$name" --dir "$STAGE_DIR" --clobber
}

if [[ "$PHASE" == prepare ]]; then
  rm -rf "$DELTA_CACHE_HOME"
  mkdir -p "$DELTA_CACHE_HOME"
  [[ -n "${SPARKLE_PUBLIC_ED_KEY:-}" ]] || exit 0
  test -f "$APP/Contents/Info.plist"
  # Sparkle 工具链是**被执行**的下载物：必须 -f（HTTP 错误不当成产物）+ 固定 SHA-256。
  # 升级 Sparkle 版本时同步更新哈希（哈希来自 release asset 本体）。
  SPARKLE_TARBALL_SHA256="c2bf58aa8387266ac179357b1415d6f2635f044da8be41042af32425dae6da0c"
  curl -fsSL --retry 3 -o /tmp/sparkle.tar.xz "https://github.com/sparkle-project/Sparkle/releases/download/2.10.0/Sparkle-2.10.0.tar.xz"
  echo "${SPARKLE_TARBALL_SHA256}  /tmp/sparkle.tar.xz" | shasum -a 256 -c -
  rm -rf /tmp/sparkle-bin && mkdir -p /tmp/sparkle-bin && tar -xJf /tmp/sparkle.tar.xz -C /tmp/sparkle-bin
  rm -rf "$STAGE_DIR" /tmp/appcast-out /tmp/stable-feed /tmp/rolling-feed
  mkdir -p "$STAGE_DIR" /tmp/appcast-out
  # stage **本通道**的历史归档（旧包只作 delta 基线；逐条精确
  # 文件名，绝不用宽 glob）。staging 失败只降级为「本次无 delta」并 loud 警告——
  # 不 fail release（delta 缺失不产生死链）；staged ≥1 却没产出 delta 由 verify 门禁
  # FAIL，但 Sparkle 自己按体积规则（delta > 7/8 整包）主动放弃的那些走 loud 降级
  # （见下方 DECLINED_DELTAS 标记判定；两者必须分开，否则体积规则会误红正式发布）。
  STAGED_PREVIOUS=0
  NEWEST_PREVIOUS_VERSION=""
  STAGED_BUNDLES=""
  # 当前 app 的分支点与构建号：Sparkle 按 branch point（最低系统/硬件需求）分组，不同分支的
  # 历史包会产出**第二个 feed 条目**（stable 的 --single-item 会红），delta 也不保证可用。
  CURRENT_MIN_SYSTEM="$(plutil -extract LSMinimumSystemVersion raw -o - "$APP/Contents/Info.plist" 2>/dev/null || true)"
  NEW_BUNDLE="$(plutil -extract CFBundleVersion raw -o - "$APP/Contents/Info.plist")"
  [[ -n "$NEW_BUNDLE" ]] || { echo "::error::missing CFBundleVersion in the signed app"; exit 1; }
  # staged 归档能否当 delta 基线：主 app 必须带**与当前发布公钥一致**的 SUPublicEDKey
  # （空值/缺失一律拒绝：本仓库无密钥构建正是 <key>SUPublicEDKey</key><string></string>，
  # Sparkle 会发出一个「任何公钥都验不过」的 delta，且既不警告也不写放弃标记），
  # 且必须与当前 app 同分支。密钥轮换后残留的旧基线同样在这里被过滤。
  baseline_can_use_delta() {
    local zip="$1" key="" branch=""
    key="$(plist_field "$zip" SUPublicEDKey)" || return 1
    [[ "$key" == "$SPARKLE_PUBLIC_ED_KEY" ]] || return 1
    if [[ -n "$CURRENT_MIN_SYSTEM" ]]; then
      branch="$(plist_field "$zip" LSMinimumSystemVersion || true)"
      [[ "$branch" == "$CURRENT_MIN_SYSTEM" ]] || return 1
    fi
    return 0
  }
  if [[ "$CHANNEL" == "stable" ]]; then
    # 只有带 native zip 的 stable release 能当基线；没有 native zip 的跳过、不占配额。
    PREV_TAGS="$(gh release list --repo "$GITHUB_REPOSITORY" --exclude-drafts --exclude-pre-releases --limit 30 --json tagName --jq '.[].tagName')" \
      || { echo "::warning::stable release listing failed — no previous stable archive staged (this release carries no delta)"; PREV_TAGS=""; }
    for TAG in $PREV_TAGS; do
      [[ "$STAGED_PREVIOUS" -ge "$DELTA_SOURCES" ]] && break
      [[ "$TAG" == "v${VERSION}" ]] && continue
      ASSETS="$(release_assets "$TAG" 2>/tmp/stable-assets.err)" || { echo "::warning::stable $TAG asset listing failed（$(tr '\n' ' ' </tmp/stable-assets.err)）— stopping previous-zip staging"; break; }
      NAME=""
      HAS_APPCAST="false"
      for ASSET in $(cut -f 1 <<<"$ASSETS"); do
        case "$ASSET" in
          # beta 归档绝不进 stable 收件目录（正常状态下滚动 release 是 prerelease 被
          # --exclude-pre-releases 挡掉；这一条防它哪天被清掉 prerelease 标记）。
          dsh-chamber-[0-9]*-beta.*-macos-arm64.zip) ;;
          dsh-chamber-[0-9]*-macos-arm64.zip) NAME="$ASSET" ;;
          appcast-swift.xml) HAS_APPCAST="true" ;;
        esac
      done
      if [[ -z "$NAME" ]]; then
        echo "::notice::stable $TAG has no native zip — skipped for delta staging"
        continue
      fi
      # 没有 appcast 的旧发布 = 未配置 Sparkle 公钥：其 app 可能没有 SUPublicEDKey
      # （generate_appcast 产不出 delta → verify 会硬 FAIL）或没有内嵌 stable SUFeedURL
      # （会被分到别的 feed → multiple appcasts found 直接红）。这类归档绝不作基线。
      if [[ "$HAS_APPCAST" != "true" ]]; then
        echo "::notice::stable $TAG has no appcast-swift.xml (当时未配置 Sparkle 密钥) — 不作 delta 基线"
        continue
      fi
      if download_history_archive "$TAG" "$NAME" "$ASSETS"; then
        if ! baseline_can_use_delta "$STAGE_DIR/$NAME"; then
          rm -f "$STAGE_DIR/$NAME"
          echo "::notice::stable $TAG/$NAME 不作 delta 基线：主 app 缺 SUPublicEDKey / 与当前发布公钥不一致 / 与当前 app 不同分支（Sparkle 对它既不产 delta 也不写放弃标记）"
          continue
        fi
        BUNDLE="$(plist_field "$STAGE_DIR/$NAME" CFBundleVersion || true)"
        if [[ -z "$BUNDLE" ]]; then
          rm -f "$STAGE_DIR/$NAME"
          echo "::notice::stable $TAG/$NAME 读不出 CFBundleVersion——跳过（无法做逐基线账目）"
          continue
        fi
        # 同构建号只算一个基线：否则逐基线账目会要求两个 deltaFrom（同一版本只可能有一个）。
        case " $STAGED_BUNDLES " in
          *" $BUNDLE "*)
            rm -f "$STAGE_DIR/$NAME"
            echo "::notice::stable $TAG/$NAME 与已 staged 基线同构建号（$BUNDLE）——跳过重复基线"
            continue
            ;;
        esac
        STAGED_BUNDLES="$STAGED_BUNDLES $BUNDLE"
        STAGED_PREVIOUS=$((STAGED_PREVIOUS + 1))
        [[ -z "$NEWEST_PREVIOUS_VERSION" ]] && NEWEST_PREVIOUS_VERSION="${TAG#v}"
        echo "staged previous stable archive $TAG/$NAME"
      else
        echo "::warning::failed to download previous stable archive $TAG/$NAME — delta coverage reduced"
      fi
    done
  else
    CURRENT_NAME="$(basename "$ZIP")"
    BETA_NAMES=""
    if ROLLING_ASSETS="$(release_assets "$ROLLING_TAG" 2>/tmp/rolling-assets.err)"; then
      BETA_NAMES="$(cut -f 1 <<<"$ROLLING_ASSETS" \
        | grep -E '^dsh-chamber-[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+-macos-arm64\.zip$' | sort -Vr || true)"
    else
      if grep -qiE 'not found' /tmp/rolling-assets.err; then
        echo "::notice::滚动 release 尚不存在（首个 beta）——本次不 stage 历史 beta（无 delta）"
      else
        echo "::warning::滚动 release 资产列表读取失败（首个 beta 时尚无滚动 release，属正常；错误：$(tr '\n' ' ' </tmp/rolling-assets.err)）——本次不 stage 历史 beta（无 delta）"
      fi
    fi
    for NAME in $BETA_NAMES; do
      [[ "$STAGED_PREVIOUS" -ge "$DELTA_SOURCES" ]] && break
      [[ "$NAME" == "$CURRENT_NAME" ]] && continue
      if download_history_archive "$ROLLING_TAG" "$NAME" "$ROLLING_ASSETS"; then
        if ! baseline_can_use_delta "$STAGE_DIR/$NAME"; then
          rm -f "$STAGE_DIR/$NAME"
          echo "::notice::beta $NAME 不作 delta 基线：主 app 缺 SUPublicEDKey / 与当前发布公钥不一致 / 与当前 app 不同分支（Sparkle 对它既不产 delta 也不写放弃标记）"
          continue
        fi
        BUNDLE="$(plist_field "$STAGE_DIR/$NAME" CFBundleVersion || true)"
        if [[ -z "$BUNDLE" ]]; then
          rm -f "$STAGE_DIR/$NAME"
          echo "::notice::beta $NAME 读不出 CFBundleVersion——跳过（无法做逐基线账目）"
          continue
        fi
        case " $STAGED_BUNDLES " in
          *" $BUNDLE "*)
            rm -f "$STAGE_DIR/$NAME"
            echo "::notice::beta $NAME 与已 staged 基线同构建号（$BUNDLE）——跳过重复基线"
            continue
            ;;
        esac
        STAGED_BUNDLES="$STAGED_BUNDLES $BUNDLE"
        STAGED_PREVIOUS=$((STAGED_PREVIOUS + 1))
        if [[ -z "$NEWEST_PREVIOUS_VERSION" ]]; then
          NEWEST_PREVIOUS_VERSION="${NAME#dsh-chamber-}"
          NEWEST_PREVIOUS_VERSION="${NEWEST_PREVIOUS_VERSION%-macos-arm64.zip}"
        fi
        echo "staged previous beta archive $NAME"
      else
        echo "::warning::failed to download previous beta archive $NAME — delta coverage reduced"
      fi
    done
  fi
  if [[ "$STAGED_PREVIOUS" -eq 0 ]]; then
    echo "::warning::no previous ${CHANNEL} archive staged — ${APPCAST} carries no delta (full-zip updates only)"
  else
    echo "::notice::staged ${STAGED_PREVIOUS} previous ${CHANNEL} archive(s) for delta generation (newest=${NEWEST_PREVIOUS_VERSION})"
    # Use Sparkle's own archive validation and content-addressed extraction cache.
    # No release version is selected. The all-zero seed is a public placeholder.
    CACHE_STARTED=$SECONDS
    CACHE_LOG="$DELTA_CACHE_HOME/prepare.log"
    if CFFIXED_USER_HOME="$DELTA_CACHE_HOME" /tmp/sparkle-bin/bin/generate_appcast \
      --ed-key-file - --versions __chamber_cache_only__ --maximum-deltas 0 --verbose \
      -o "$DELTA_CACHE_HOME/unused.xml" "$STAGE_DIR" \
      > "$CACHE_LOG" 2>&1 <<<'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' &&
      [[ "$(grep -c '^Found archive ' "$CACHE_LOG" || true)" == "$STAGED_PREVIOUS" ]]; then
      echo "[release-timing] sparkle_history_cache_seconds=$((SECONDS - CACHE_STARTED)) files=$STAGED_PREVIOUS"
    else
      cat "$CACHE_LOG" >&2
      echo '::warning::Sparkle archive preflight did not validate every baseline. Generation will extract them again.'
      rm -rf "$DELTA_CACHE_HOME"
      mkdir -p "$DELTA_CACHE_HOME"
    fi
    rm -f "$DELTA_CACHE_HOME/unused.xml" "$CACHE_LOG"
  fi
  STABLE_FEED=""
  STABLE_TAG=""
  PREVIOUS_FEED=""
  if [[ "$CHANNEL" == "beta" ]]; then
    if STABLE_TAG="$(gh api "repos/${GITHUB_REPOSITORY}/releases/latest" --jq .tag_name 2>/tmp/stable-latest.err)"; then
      mkdir -p /tmp/stable-feed
      if gh release download "$STABLE_TAG" --repo "$GITHUB_REPOSITORY" --pattern 'appcast-swift.xml' --dir /tmp/stable-feed --clobber 2>/tmp/stable-feed.err; then
        STABLE_FEED="/tmp/stable-feed/appcast-swift.xml"
      elif grep -qiE 'no assets (match|to download)|not found' /tmp/stable-feed.err; then
        echo "::warning::latest final $STABLE_TAG has no appcast-swift.xml（原生链尚未出过 final）——保留上次滚动 feed 的 final 条目"
      else
        echo "::error::读取 latest final $STABLE_TAG 的 appcast 失败（非 404/缺资产）——拒绝在未知状态下发布可能缺 final 的 beta appcast"
        cat /tmp/stable-feed.err >&2
        exit 1
      fi
    elif grep -q 'Not Found' /tmp/stable-latest.err; then
      echo "::warning::仓库尚无 final release——beta feed 无 final 条目"
    else
      echo "::error::解析 /releases/latest 失败（非 404）——拒绝发布可能缺 final 条目的 beta appcast"
      cat /tmp/stable-latest.err >&2
      exit 1
    fi
    mkdir -p /tmp/rolling-feed
    if gh release download "$ROLLING_TAG" --repo "$GITHUB_REPOSITORY" --pattern "$APPCAST" --dir /tmp/rolling-feed --clobber 2>/tmp/rolling-feed.err; then
      PREVIOUS_FEED="/tmp/rolling-feed/${APPCAST}"
    elif grep -qiE 'no assets (match|to download)|not found' /tmp/rolling-feed.err; then
      echo "::notice::滚动 beta feed 尚不存在（首个 beta）——无历史 final 条目可保留"
    else
      echo "::error::读取滚动 beta feed 失败（非 404/缺资产）——拒绝在未知状态下合并出可能缺 final 的 feed"
      cat /tmp/rolling-feed.err >&2
      exit 1
    fi
  fi
  printf '%s\n' "$NEW_BUNDLE" "$CURRENT_MIN_SYSTEM" "$STAGED_PREVIOUS" "$NEWEST_PREVIOUS_VERSION" "$STAGED_BUNDLES" \
    "$STABLE_FEED" "$STABLE_TAG" "$PREVIOUS_FEED" > "$STAGE_DIR/.prepared"
  echo "[release-timing] sparkle_prepare_seconds=$((SECONDS - PREPARE_STARTED))"
  exit 0
fi

# 密钥门禁，两支都必须显式：
#   - 两把钥匙都缺 = 该仓库没有 Sparkle 更新链，保持 loud 降级（照常出包，
#     只是原生壳看不到这次更新）；
#   - 公钥在而私钥缺 = 壳会去轮询一个没人签的 feed（"发布成功但客户端永远
#     看不到更新"）——FAIL，绝不静默发布。
if [[ -z "${SPARKLE_PRIVATE_KEY:-}" ]]; then
  if [[ -n "${SPARKLE_PUBLIC_ED_KEY:-}" ]]; then
    echo "::error::SPARKLE_PUBLIC_ED_KEY is configured but SPARKLE_PRIVATE_KEY is missing — this formal release would ship a shell polling a feed nobody signs; restore the private key or remove both secrets"
    exit 1
  fi
  echo "::warning::SPARKLE_PRIVATE_KEY absent — ${APPCAST} not generated; the native shell will not see this release through Sparkle"
  exit 0
fi
# 镜像门禁：私钥在而公钥缺 ⇒ 构建不会注入 SUPublicEDKey/SUFeedURL，
# 这类 app 永远检查不到更新，却仍带着一个签名 appcast；下一次发布又会把它的 zip 当作 delta
# 基线（generate_appcast 对无公钥的旧包产不出 delta ⇒ 下一版会硬 FAIL）。两个方向都必须显式。
if [[ -z "${SPARKLE_PUBLIC_ED_KEY:-}" ]]; then
  echo "::error::SPARKLE_PRIVATE_KEY is configured but SPARKLE_PUBLIC_ED_KEY is missing — the built app would carry no SUPublicEDKey/SUFeedURL (auto-update disabled) while still publishing a signed appcast, and the next release would stage this keyless zip as a delta baseline; restore the public key or remove both secrets"
  exit 1
fi
test -f "$ZIP" || { echo "::error::missing $ZIP (the appcast signs the final stapled release zip)"; exit 1; }

# Read data written by the prepare phase. The signing input must match the
# version and deployment branch for which the historical archives were selected.
{
  IFS= read -r NEW_BUNDLE
  IFS= read -r CURRENT_MIN_SYSTEM
  IFS= read -r STAGED_PREVIOUS
  IFS= read -r NEWEST_PREVIOUS_VERSION
  IFS= read -r STAGED_BUNDLES
  IFS= read -r STABLE_FEED
  IFS= read -r STABLE_TAG
  IFS= read -r PREVIOUS_FEED
} < "$STAGE_DIR/.prepared"
if [[ "$NEW_BUNDLE" != "$(plist_field "$ZIP" CFBundleVersion)" ||
      "$CURRENT_MIN_SYSTEM" != "$(plist_field "$ZIP" LSMinimumSystemVersion || true)" ]]; then
  echo "::error::final Sparkle archive metadata differs from the prepared signed app"
  exit 1
fi
cp -c "$ZIP" "$STAGE_DIR/" || cp "$ZIP" "$STAGE_DIR/"

# 只在写私钥时收紧权限。Sparkle 解包依赖正常的 symlink 权限。
trap 'rm -f /tmp/ed-key.txt' EXIT
(umask 077; printf '%s' "$SPARKLE_PRIVATE_KEY" > /tmp/ed-key.txt)
# enclosure 必须真实可下载。generate_appcast 缺省把 enclosure 解析为
# 「zip 文件名相对该 zip 内嵌 SUFeedURL」（ArchiveItem.archiveURL），beta zip
# 内嵌的 feed 是滚动 tag ⇒ enclosure 落在滚动 release 上。这里再用
# --download-url-prefix 显式钉住滚动 tag 下载目录（尾部斜杠是 URL(relativeTo:)
# 语义要求），且下方把收件目录里每个 zip 都上传到该 release——enclosure 逐条可
# 解析，stable 通道不传前缀、形状逐字节不变。
PREFIX_ARGS=()
if [[ -n "$ROLLING_TAG" ]]; then
  PREFIX_ARGS=(--download-url-prefix "https://github.com/${GITHUB_REPOSITORY}/releases/download/${ROLLING_TAG}/")
fi
# Sparkle 的 -o 是**输出文件路径**（help: "Path to filename for the generated appcast"），
# 传目录会以 "Is a directory" 失败。
# delta 由 generate_appcast 写进收件目录（*.delta），由下一步的上传循环一并发布。
# --maximum-versions：stable=1（feed 只留当前条目）/ beta=3（保留最近 beta 条目）；
# --maximum-deltas=本次 staging 的旧包数（下限 1/上限 5 已在上面校验）。
# Sparkle 判定「delta 不值得分发」时（delta > 7/8 整包，Appcast.swift:360）不产出
# delta、stdout 也无提示，只在**缓存目录**写一个 <delta>.ignore 标记。
# 本次发布的 CFFIXED_USER_HOME 只预载验证过的历史归档，增量标记从本次生成取证。
# 有标记 = loud 降级（这些基线走整包），没标记却没 delta = verify FAIL。
APPCAST_STARTED=$SECONDS
CFFIXED_USER_HOME="$DELTA_CACHE_HOME" /tmp/sparkle-bin/bin/generate_appcast --ed-key-file /tmp/ed-key.txt ${PREFIX_ARGS[@]+"${PREFIX_ARGS[@]}"} \
  --maximum-versions "$MAX_VERSIONS" --maximum-deltas "$DELTA_SOURCES" \
  -o "/tmp/appcast-out/${APPCAST}" "$STAGE_DIR" 2>&1 | tee /tmp/generate-appcast.log
echo "[release-timing] sparkle_generate_seconds=$((SECONDS - APPCAST_STARTED))"
rm -f /tmp/ed-key.txt
test -f "/tmp/appcast-out/${APPCAST}" || { echo "::error::generate_appcast produced no appcast"; exit 1; }
# 良构校验：合并工具只做「item 区段替换」，非良构 feed 会让 Sparkle 直接拒绝整个通道。
# xmllint 随 macOS 自带；缺失时 loud 跳过（不在发布腿引入新依赖）。
FRESH_ITEMS="$(grep -c '<item' "/tmp/appcast-out/${APPCAST}" || true)"
[[ "$FRESH_ITEMS" =~ ^[0-9]+$ ]] || { echo "::error::无法统计生成 feed 的条目数（grep 输出：'$FRESH_ITEMS'）——拒绝在未知状态下发布"; exit 1; }
if command -v xmllint >/dev/null 2>&1; then
  xmllint --noout "/tmp/appcast-out/${APPCAST}" || { echo "::error::生成的 appcast 不是良构 XML"; exit 1; }
else
  echo "::warning::xmllint 不可用——跳过生成 feed 的良构校验"
fi
# 签名问题必须 FAIL：公钥与私钥不匹配时 generate_appcast **只打警告**，并把条目发成没有
# sparkle:edSignature 的形状——「发布成功但任何客户端都验不过」，必须挡住。
if grep -qE 'does not match key EdDSA|ignored, because it could not be signed' /tmp/generate-appcast.log; then
  echo "::error::generate_appcast 报告 EdDSA 签名问题（公钥不匹配 / delta 签不上）——本 feed 的条目没有有效签名，客户端永远验不过；拒绝发布"
  grep -E 'does not match key EdDSA|ignored, because it could not be signed' /tmp/generate-appcast.log
  exit 1
fi
# Sparkle 把**解包出的 app bundle**也放在同一个 cache 树里，所以只看 marker 目录（标记写在
# 该目录的直接子项）。布局变更时退回整棵 cache 树的 *.delta*.ignore 兜底。
MARKER_DIR="$DELTA_CACHE_HOME/Library/Caches/Sparkle_generate_appcast"
[[ -d "$MARKER_DIR" ]] || MARKER_DIR="$DELTA_CACHE_HOME"
# 「delta 根本生成不出来」（不支持的旧归档格式）不写放弃标记，但同样是「该基线没有 delta」；
# 逐基线账目下面会用它解释「既无 delta 又无标记」的差额。
CREATE_FAILURES="$(grep -c 'Could not create delta update' /tmp/generate-appcast.log || true)"
[[ "$CREATE_FAILURES" =~ ^[0-9]+$ ]] || { echo "::error::无法统计 delta 生成失败条数（grep 输出：'$CREATE_FAILURES'）——拒绝在未知状态下发布"; exit 1; }
# 逐基线账目（取代总数相减）：每个 staged 基线要么在 appcast 里有它自己的
# sparkle:deltaFrom，要么 Sparkle 为 (新构建号, 它) 写过放弃标记；两者都不是 = 静默丢失，
# 必须点名 FAIL。逐条归因同时避免「多 branch / 多条 feed 的标记互相顶替」把真丢失算成放弃。
MATCHED_DELTAS=0
DECLINED_DELTAS=0
UNACCOUNTED_BASELINES=""
for OLD in $STAGED_BUNDLES; do
  if grep -q "sparkle:deltaFrom=\"$OLD\"" "/tmp/appcast-out/${APPCAST}"; then
    MATCHED_DELTAS=$((MATCHED_DELTAS + 1))
    continue
  fi
  if ls "$MARKER_DIR"/*"${NEW_BUNDLE}-${OLD}.delta"*.ignore >/dev/null 2>&1; then
    DECLINED_DELTAS=$((DECLINED_DELTAS + 1))
    continue
  fi
  UNACCOUNTED_BASELINES="$UNACCOUNTED_BASELINES $OLD"
done
UNACCOUNTED_COUNT=0
for _OLD in $UNACCOUNTED_BASELINES; do UNACCOUNTED_COUNT=$((UNACCOUNTED_COUNT + 1)); done
if [[ "$UNACCOUNTED_COUNT" -gt "$CREATE_FAILURES" ]]; then
  echo "::error::以下 staged 基线既没有 delta 也没有放弃标记：$UNACCOUNTED_BASELINES（delta 生成失败 $CREATE_FAILURES 个）——增量链静默退化"
  exit 1
fi
if [[ "$UNACCOUNTED_COUNT" -gt 0 ]]; then
  echo "::warning::$UNACCOUNTED_COUNT 个基线因 delta 生成失败走整包（无放弃标记）：$UNACCOUNTED_BASELINES"
fi
if [[ "$DECLINED_DELTAS" -gt 0 ]]; then
  echo "::warning::Sparkle 主动放弃 $DECLINED_DELTAS 个基线（delta > 7/8 整包，Appcast.swift:360）——这些基线走整包下载"
fi
# 发布物门禁（本版本条目 + 本版本 zip enclosure；stable 额外要求单条目）
# + 增量门禁（staged 过的旧归档必须尽量产出 delta，绝不静默退回全量）：
# 无放弃标记时按「最新基线精确 + 条数 ≥ staged」断言；Sparkle 主动放弃时按剩余条数断言。
EXPECTED_DELTAS=$MATCHED_DELTAS
VERIFY_ARGS=()
[[ "$CHANNEL" == "stable" ]] && VERIFY_ARGS+=(--single-item)
if [[ "$STAGED_PREVIOUS" -ge 1 && -n "$NEWEST_PREVIOUS_VERSION" ]]; then
  if [[ "$DECLINED_DELTAS" -eq 0 && "$UNACCOUNTED_COUNT" -eq 0 ]]; then
    # 全部基线都产出了 delta：最新基线按版本精确断言 + 条数守恒。
    VERIFY_ARGS+=(--expect-delta-from "$NEWEST_PREVIOUS_VERSION" --expect-delta-count "$STAGED_PREVIOUS")
  elif [[ "$EXPECTED_DELTAS" -ge 1 ]]; then
    # 有基线被 Sparkle 主动放弃/生成失败：只要求剩余基线都真的产出了 delta。
    VERIFY_ARGS+=(--expect-delta-count "$EXPECTED_DELTAS")
  fi
fi
FINAL_ARGS=()
# beta feed 的 final 条目从**已发布 stable feed** 复制（缺 stable
# feed 时保留上次滚动 feed 的 final 条目）；stable zip 绝不进 beta 收件目录——两通道
# 的收件目录/feed/上传面完全分开（generate_appcast 的 feed 分组约束）。
if [[ "$CHANNEL" == "beta" ]]; then
  MERGE_ARGS=(--beta "/tmp/appcast-out/${APPCAST}" -o "/tmp/appcast-out/${APPCAST}.merged")
  if [[ -n "$STABLE_FEED" ]]; then
    MERGE_ARGS+=(--stable "$STABLE_FEED")
    # final 条目挂在**版本固定**前缀（v<stable-tag> 的资产不可变）上，不依赖
    # releases/latest：否则后续一个没有 keyed appcast 的正式版会把 latest 移走，
    # 被保留的 final 条目就成 404。
    MERGE_ARGS+=(--download-url-prefix "https://github.com/${GITHUB_REPOSITORY}/releases/download/${STABLE_TAG}/")
  fi
  [[ -n "$PREVIOUS_FEED" ]] && MERGE_ARGS+=(--previous "$PREVIOUS_FEED")
  # 与 generate_appcast 的 --maximum-versions 同口径：合并会把旧 feed 里的 beta 条目
  # 也并进来（staging 少收归档时旧 beta 不许消失），但 feed 长度仍须有限。
  MERGE_ARGS+=(--beta-item-limit "$MAX_VERSIONS")
  MERGE_OUTPUT="$(node scripts/release/feed/merge-native-feed.mjs ${MERGE_ARGS[@]+"${MERGE_ARGS[@]}"})"
  echo "$MERGE_OUTPUT"
  # 合并必须**只增不减**：beta 条目丢失 = 滚动通道上旧 beta 的可见性静默消失，
  # 而 verify 只看「本版本条目 + final 条目」，看不到条目数变化。
  MERGED_ITEMS="$(grep -c '<item' "/tmp/appcast-out/${APPCAST}.merged" || true)"
  [[ "$MERGED_ITEMS" =~ ^[0-9]+$ ]] || { echo "::error::无法统计合并 feed 的条目数（grep 输出：'$MERGED_ITEMS'）——拒绝在未知状态下发布"; exit 1; }
  if [[ "$MERGED_ITEMS" -lt "$FRESH_ITEMS" ]]; then
    echo "::error::合并后条目数减少（$FRESH_ITEMS → $MERGED_ITEMS）——beta 条目被丢掉会让 beta.N-1 的可见性消失"
    exit 1
  fi
  if command -v xmllint >/dev/null 2>&1; then
    xmllint --noout "/tmp/appcast-out/${APPCAST}.merged" || { echo "::error::合并后的滚动 feed 不是良构 XML"; exit 1; }
  else
    echo "::warning::xmllint 不可用——跳过合并 feed 的良构校验"
  fi
  mv "/tmp/appcast-out/${APPCAST}.merged" "/tmp/appcast-out/${APPCAST}"
  # final 条目的可见性在「尚无带原生包的正式版」时只能 loud 降级：
  # 只有合并结果真的带 final 条目才要求它——绝不因此阻塞 beta 通道。
  if [[ "$MERGE_OUTPUT" == *"finalItem=0"* ]]; then
    echo "::warning::滚动 beta feed 暂无 final 条目（尚无带原生包的正式版）——本次只校验 beta 条目（S-23 在首个 keyed final 后生效）"
  else
    FINAL_ARGS+=(--expect-final-item)
  fi
fi
# Verify the archive bytes advertised by the exact feed that will be uploaded.
node scripts/release/feed/verify-native-appcast.mjs "$VERSION" "/tmp/appcast-out/${APPCAST}" \
  --signatures-dir "$STAGE_DIR" --public-key "$SPARKLE_PUBLIC_ED_KEY" \
  ${FINAL_ARGS[@]+"${FINAL_ARGS[@]}"} ${VERIFY_ARGS[@]+"${VERIFY_ARGS[@]}"}
# draft 上的 appcast 交给下一步（Upload native artifacts）在**归档之后**上传：
# 「归档先于 feed」在 draft 面同样成立——任何时刻读 draft 都能解析到真实资产，
# 不依赖「draft 对客户端不可见」这一间接论证。这里只落盘供下一步使用。
cp "/tmp/appcast-out/${APPCAST}" "macos/release/${APPCAST}"
# beta 的**滚动发布**不在本步执行——rolling release 是公开面
# （beta 客户端 SUFeedURL 指向它），发布挪到 verify 步之后（下一步
# "Upload native artifacts"），未经 codesign/stapler/架构校验的归档绝不
# 暴露给 beta 客户端；v${VERSION} 的本次上传落在 draft 上（finalize 前
# 不可见）。本步只保证 $STAGE_DIR（enclosure 引用集合）与 appcast 文件就绪，
# 供下一步按「归档 → appcast」顺序滚动发布。
echo "${APPCAST} signed and staged for upload"

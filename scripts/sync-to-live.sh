#!/usr/bin/env bash
# 把 pi-web-access 扩展到本机 pi 的**全局**扩展目录上线。
#
#   部署目录是**产物**：改动一律先回仓库 → `pnpm run check` → 同步 → pi 里 `/reload`。
#   仓库 → 线上是单向的，这个脚本只负责下行。
#
# 用法：
#   bash scripts/sync-to-live.sh                  # 默认 dry-run，只报告差异
#   bash scripts/sync-to-live.sh --apply          # 真正同步（先备份线上）
#   bash scripts/sync-to-live.sh --apply --force  # 线上无改动也强制重写
#
# 部署布局（pi 只自动发现 `extensions/<dir>/index.ts`，
# 目录里的 extensions/ 与 src/ 不会被当成第二个扩展二次加载）：
#   <agent>/extensions/web-access/
#   ├── index.ts                    # 生成的转发入口
#   ├── extensions/web-access.ts    # 仓库入口副本（逐字节一致，cmp 校验）
#   └── src/                        # 仓库 src/ 副本（运行时全部实现）
#
# 引擎 key 由扩展自己读：**shell 环境变量优先**（DEEPSEEK_API_KEY / EXA_API_KEY /
# TAVILY_API_KEY / KEENABLE_API_KEY），其次 agent 数据目录下的
# web-access-data/web-access.env（用 `/web-access` 面板交互式写入，0600）。
# 缺 key 的引擎不进候选池；本脚本不写、不读任何 key。默认数据目录不在部署目录内，
# 更新代码不会碰到它；旧版部署目录里的 .web-access-data 仍会临时保留，供扩展首次
# 加载时自动迁移到新的 agent 数据目录。

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
agent="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
target="$agent/extensions/web-access"
legacy_state_dir=".web-access-data"
backup_dir="$repo/backups"
name="web-access"

apply=0
force=0
for arg in "$@"; do
	case "$arg" in
		--apply) apply=1 ;;
		--force) force=1 ;;
		--dry-run) apply=0 ;;
		-h|--help) sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
		*) echo "未知参数：$arg（可用：--apply / --force / --dry-run）" >&2; exit 64 ;;
	esac
done

for required in extensions/web-access.ts src; do
	if [ ! -e "$repo/$required" ]; then
		echo "仓库里没找到 $required，检查路径：$repo" >&2
		exit 1
	fi
done

# 入口文件 + src/ 下所有 .ts（运行时全部实现，缺一个就 import 失败）
files=("extensions/web-access.ts")
while IFS= read -r f; do
	files+=("$f")
done < <(cd "$repo" && find src -name '*.ts' -type f | sort)

commit="$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo unknown)"
dirty=""
if ! git -C "$repo" diff --quiet HEAD -- extensions src 2>/dev/null; then
	dirty=" （工作区 extensions/ 或 src/ 有未提交改动）"
fi

echo "仓库: $repo @ $commit$dirty"
echo "线上: $target"
echo

drift=()
if [ ! -f "$target/index.ts" ]; then
	drift+=("index.ts (线上缺失)")
fi
for rel in "${files[@]}"; do
	src="$repo/$rel"
	dst="$target/$rel"
	if [ ! -f "$dst" ]; then
		drift+=("$rel (线上缺失)")
	elif ! cmp -s "$src" "$dst"; then
		lines="$(diff "$dst" "$src" 2>/dev/null | grep -c '^[<>]' || true)"
		drift+=("$rel (${lines:-?} 行差异)")
	fi
done
# 线上多出来的文件（旧版遗留、改过名的模块）
if [ -d "$target" ]; then
	while IFS= read -r dst; do
		rel="${dst#"$target"/}"
		case "$rel" in
			index.ts|.deployed-from|.web-access-data|.web-access-data/*) continue ;;
		esac
		expected=0
		for want in "${files[@]}"; do [ "$rel" = "$want" ] && expected=1; done
		[ "$expected" -eq 0 ] && drift+=("$rel (线上多余，同步时删除)")
	done < <(find "$target" -type f | sort)
fi

if [ "${#drift[@]}" -eq 0 ] && [ "$force" -eq 0 ]; then
	echo "✅ 线上与仓库一致（${#files[@]} 个运行时文件），无需同步"
	exit 0
fi

if [ "$apply" -eq 0 ]; then
	echo "⚠️  发现 ${#drift[@]} 处差异（dry-run，未写入）："
	printf '   - %s\n' "${drift[@]}"
	echo
	echo "要真正上线：bash scripts/sync-to-live.sh --apply"
	exit 2
fi

mkdir -p "$backup_dir"
state_backup="$(mktemp -d)"
cleanup_state_backup() { rm -rf "$state_backup"; }
trap cleanup_state_backup EXIT
if [ -d "$target/$legacy_state_dir" ]; then
	cp -a "$target/$legacy_state_dir" "$state_backup/$legacy_state_dir"
fi

stamp="$(date +%Y%m%d-%H%M%S)"
backup="$backup_dir/$name.live-$stamp.tgz"
if [ -d "$target" ]; then
	tar -czf "$backup" -C "$agent/extensions" "$name" 2>/dev/null || true
	echo "已备份线上 → $backup"
fi

rm -rf "$target"
mkdir -p "$target"
for rel in "${files[@]}"; do
	mkdir -p "$target/$(dirname "$rel")"
	cp "$repo/$rel" "$target/$rel"
done

if [ -d "$state_backup/$legacy_state_dir" ]; then
	cp -a "$state_backup/$legacy_state_dir" "$target/"
fi

# 生成的转发入口：真源入口的相对 import 是 ../src/…，所以副本保持仓库的目录层次
cat >"$target/index.ts" <<EOF
/**
 * ⚠️ 部署副本（由仓库 $name 的 scripts/sync-to-live.sh 生成，会被整体覆盖）。
 *
 * 真源：$repo/extensions/web-access.ts
 * 要改代码请改仓库 → pnpm run check → sync-to-live.sh --apply → pi 里 /reload。
 */
export { default } from "./extensions/web-access.ts";
EOF

fail=0
for rel in "${files[@]}"; do
	if ! cmp -s "$repo/$rel" "$target/$rel"; then
		echo "❌ 校验失败：$rel" >&2
		fail=1
	fi
done
if [ ! -f "$target/index.ts" ] || ! grep -q '"./extensions/web-access.ts"' "$target/index.ts"; then
	echo "❌ 校验失败：index.ts" >&2
	fail=1
fi
if [ "$fail" -ne 0 ]; then
	echo "同步后校验失败，可用备份回滚：$backup" >&2
	exit 1
fi

{
	echo "from=$repo"
	echo "commit=$commit"
	echo "synced_at=$(date -Iseconds)"
	for rel in "${files[@]}"; do
		printf '%s  %s\n' "$(md5sum "$target/$rel" | cut -d' ' -f1)" "$rel"
	done
} >"$target/.deployed-from"

echo "✅ 已上线 ${#files[@]} 个运行时文件（+ 生成的 index.ts）并校验通过"
echo "   标记写入 $target/.deployed-from"
echo "   在 pi 里执行 /reload 生效；运行时数据位于 $agent/web-access-data"
echo "   引擎 key：环境变量优先，其次 $agent/web-access-data/web-access.env"
echo "   （key 用 pi 里的 /web-access 配置）。"

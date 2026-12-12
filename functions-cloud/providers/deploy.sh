#!/usr/bin/env bash
# 承载层部署脚本：4 个 TCB 函数
#
# 前置条件：
#   TCB（可选）：
#   1. 已 `tcb login`（腾讯云 TCB CLI，@cloudbase/cli）
#   2. 每个函数的 tcb.json 里 envVariables 填入真实密钥
#
# 用法：
#   cd functions-cloud/providers
#   bash deploy.sh tcb        # 部署 4 个 TCB 函数
#   bash deploy.sh tcb asr    # 只部署单个函数
set -euo pipefail

cd "$(dirname "$0")"

# ── TCB：4 个函数（asr / smtp-recovery / net-diagnose / reverse-geocode）──
# 实测环境：@cloudbase/cli 3.9.1（2026-11）。要点：
#   1. 云函数运行时只认 CJS + 默认入口 index.main → 必须先用 esbuild 编译 TS
#   2. fn deploy 必须带 --path /<name> 才会创建「HTTP 访问服务」，否则是纯 Event 函数、无公网 URL
#   3. fn deploy 不读 tcb.json 的 envVariables → 环境变量要用 tcb api scf UpdateFunctionConfiguration 单独写
#   4. 公网 URL 固定为 https://<envId>.service.tcloudbase.com/<path>
#   5. Git Bash 会把 /<name> 转成 Windows 路径 → 必须设 MSYS2_ARG_CONV_EXCL
deploy_tcb() {
  local TCB_CLI="${TCB_CLI:-npx -y @cloudbase/cli}"
  local TCB_ENV_ID="${TCB_ENV_ID:-}"
  local ONLY_FN="${2:-}"

  if [[ -z "${TCB_ENV_ID}" ]]; then
    echo "!!! 缺少 TCB 环境 ID。请：export TCB_ENV_ID=<instanceId>（npx -y @cloudbase/cli env list --json 可查）"
    exit 1
  fi

  local FN_LIST=("${ONLY_FN:-}")
  if [[ -z "${ONLY_FN}" ]]; then
    FN_LIST=(asr smtp-recovery net-diagnose reverse-geocode)
  fi

  for fn in "${FN_LIST[@]}"; do
    echo "--- 部署 TCB 函数 ${fn} ---"
    mkdir -p "../deploy/${fn}"

    # 1) TS → CJS。中转 ASCII 临时目录，规避 esbuild 在中文路径下参数解析异常。
    local TMPDIR_BUILD
    TMPDIR_BUILD="$(mktemp -d)"
    cp "${fn}/index.ts" "${TMPDIR_BUILD}/index.ts"
    npx -y esbuild "${TMPDIR_BUILD}/index.ts" \
      --bundle --platform=node --target=node18 --format=cjs \
      --outfile="${TMPDIR_BUILD}/index.js" || { echo "!!! ${fn} 编译失败，跳过"; continue; }
    cp "${TMPDIR_BUILD}/index.js" "../deploy/${fn}/index.js"
    rm -rf "${TMPDIR_BUILD}"
    printf '{"name":"%s","version":"1.0.0","main":"index.js"}\n' "${fn}" > "../deploy/${fn}/package.json"

    # 2) 部署 + 创建 HTTP 访问服务路径（--path 是关键）。
    printf 'y\n' | MSYS2_ARG_CONV_EXCL="/${fn}" ${TCB_CLI} fn deploy "${fn}" \
      --force --dir "../deploy/${fn}" --path "/${fn}" || {
        echo "!!! 函数 ${fn} 部署失败，继续下一个"; continue;
      }

    # 3) 读非空密钥写进云函数环境变量。
    #    真实密钥放 tcb.local.json（已 gitignore），仓库里的 tcb.json 只是空值模板。
    local BODY
    BODY="$(TCB_ENV_ID="${TCB_ENV_ID}" FN_NAME="${fn}" node -e '
      const fs = require("fs");
      const dir = "./" + process.env.FN_NAME + "/";
      const local = dir + "tcb.local.json";
      const c = require(fs.existsSync(local) ? local : dir + "tcb.json");
      const vars = Object.entries(c.envVariables || {})
        .filter(([, v]) => String(v) !== "")
        .map(([Key, Value]) => ({ Key, Value: String(Value) }));
      process.stdout.write(JSON.stringify({
        Namespace: process.env.TCB_ENV_ID,
        FunctionName: process.env.FN_NAME,
        Environment: { Variables: vars }
      }));
    ')" || { echo "!!! ${fn} tcb.json 解析失败"; continue; }
    ${TCB_CLI} api scf UpdateFunctionConfiguration --body "${BODY}" >/dev/null \
      && echo "    环境变量已写入（$(echo "${BODY}" | grep -o '"Key"' | wc -l) 项）" \
      || echo "!!! ${fn} 环境变量写入失败（可手动重试该 api 调用）"

    echo "    URL: https://${TCB_ENV_ID}.service.tcloudbase.com/${fn}"
  done

  echo ""
  echo "============================================================"
  echo "✅ TCB 网关根（VITE_CLOUD_FN_BASE_URL）："
  echo "   https://${TCB_ENV_ID}.service.tcloudbase.com"
  echo "⚠️  只有 4 个函数全部部署完才填这个值；否则未部署的能力会 404。"
  echo "   想单独启用某一类能力，见 DEPLOY.md「渐进式切换」一节。"
  echo "============================================================"
}

case "${1:-tcb}" in
  tcb) deploy_tcb "${1}" "${2:-}" ;;
  *) echo "用法: $0 [tcb] [可选:只部署某个 TCB 函数名，如 asr]"; exit 1 ;;
esac

echo ""
echo "📌 回填前端 URL 后可真机验收（DEPLOY.md 验收对照表）："
echo "  TCB 网关 URL  → VITE_CLOUD_FN_BASE_URL"
echo "  注释掉该 URL → 自动回落旧 supabaseUrl + /functions/v1/* 网关"

#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# aiNovel Docker 一键部署脚本（支持本地 local 与远程服务器 remote）
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEFAULT_CONFIG="${SCRIPT_DIR}/deploy.conf"

CONFIG_FILE="${DEFAULT_CONFIG}"
CLI_DEPLOY_MODE=""
CLI_BUMP_MODE=""
CLI_EXPLICIT_VERSION=""
NO_BUILD=false
DRY_RUN=false

# 颜色输出
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info()  { echo -e "${BLUE}[INFO]${NC} $*"; }
log_ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

usage() {
  cat <<EOF
用法: $(basename "$0") [选项]

选项:
  -c, --config <路径>   指定部署配置文件（默认: deploy/deploy.conf）
      --local           强制使用本地 Docker 部署（覆盖配置文件中的 DEPLOY_MODE）
      --remote          强制使用远程服务器部署（覆盖配置文件中的 DEPLOY_MODE）
      --bump <类型>     版本递增方式：patch（默认）/ minor / major / none
      --no-bump         本次发布不递增版本号（沿用 VERSION 文件）
      --version <版本>  显式指定本次发布版本号（如 1.2.0），并更新 VERSION 文件
      --no-build        仅同步/更新配置并重启容器，跳过镜像重新构建
      --dry-run         预演模式：检查配置并展示将执行的动作，不实际修改目标环境
  -h, --help            显示此帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -c|--config)
      [[ $# -lt 2 ]] && { log_error "参数 $1 需要指定配置文件路径"; exit 1; }
      CONFIG_FILE="$2"
      shift 2
      ;;
    --local)
      CLI_DEPLOY_MODE="local"
      shift
      ;;
    --remote)
      CLI_DEPLOY_MODE="remote"
      shift
      ;;
    --bump)
      [[ $# -lt 2 ]] && { log_error "参数 $1 需要指定递增类型 (patch|minor|major|none)"; exit 1; }
      CLI_BUMP_MODE="$2"
      shift 2
      ;;
    --no-bump)
      CLI_BUMP_MODE="none"
      shift
      ;;
    --version)
      [[ $# -lt 2 ]] && { log_error "参数 $1 需要指定版本号"; exit 1; }
      CLI_EXPLICIT_VERSION="$2"
      shift 2
      ;;
    --no-build)
      NO_BUILD=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_error "未知参数: $1"
      usage
      exit 1
      ;;
  esac
done

# 1. 加载配置文件
if [[ ! -f "$CONFIG_FILE" ]]; then
  log_error "找不到配置文件: $CONFIG_FILE"
  log_info "请先复制模板并填写配置: cp deploy/deploy.conf.example deploy/deploy.conf"
  exit 1
fi

# shellcheck disable=SC1090
source "$CONFIG_FILE"

# 2. 设置默认值与校验
DEPLOY_MODE="${CLI_DEPLOY_MODE:-${DEPLOY_MODE:-remote}}"
SERVER_PORT="${SERVER_PORT:-22}"
SERVER_USER="${SERVER_USER:-root}"
SSH_KEY_PATH="${SSH_KEY_PATH:-}"
DB_MODE="${DB_MODE:-bundled}"
DOCKER_NETWORK="${DOCKER_NETWORK:-}"
APP_PORT="${APP_PORT:-8000}"
PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-}"
COOKIE_SECURE="${COOKIE_SECURE:-false}"
REGISTRATION_ENABLED="${REGISTRATION_ENABLED:-true}"
ALLOW_PRIVATE_AI_ENDPOINTS="${ALLOW_PRIVATE_AI_ENDPOINTS:-false}"
USE_SUDO="${USE_SUDO:-auto}"
AUTO_BUMP_VERSION="${CLI_BUMP_MODE:-${AUTO_BUMP_VERSION:-patch}}"
JWT_SECRET="${JWT_SECRET:-}"
ENCRYPTION_KEY="${ENCRYPTION_KEY:-}"
ADMIN_USERNAME="${ADMIN_USERNAME:-}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
MEDIA_DIR="${MEDIA_DIR:-./media}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
EXTRA_ENV="${EXTRA_ENV:-}"

case "$DEPLOY_MODE" in
  remote)
    for cmd in ssh rsync; do
      if ! command -v "$cmd" >/dev/null 2>&1; then
        log_error "remote 模式需要本地命令: $cmd"
        exit 1
      fi
    done
    if [[ -z "${SERVER_IP:-}" || "$SERVER_IP" == "1.2.3.4" ]]; then
      log_error "remote 模式请在配置文件中填写有效的 SERVER_IP"
      exit 1
    fi
    if [[ -z "${DEPLOY_DIR:-}" || "${DEPLOY_DIR:0:1}" != "/" ]]; then
      log_error "remote 模式下 DEPLOY_DIR 必须为服务器上的绝对路径（以 / 开头），当前为: ${DEPLOY_DIR:-空}"
      exit 1
    fi
    ;;
  local)
    ;;
  *)
    log_error "无效的 DEPLOY_MODE: $DEPLOY_MODE（仅支持 remote 或 local）"
    exit 1
    ;;
esac

case "$DB_MODE" in
  bundled)
    if [[ -z "${POSTGRES_USER:-}" || -z "${POSTGRES_PASSWORD:-}" || -z "${POSTGRES_DB:-}" ]]; then
      log_error "DB_MODE=bundled 时，POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB 均为必填项"
      exit 1
    fi
    if [[ "$POSTGRES_PASSWORD" == "change-me-strong-password" || "$POSTGRES_PASSWORD" == "change-me" ]]; then
      log_error "请修改默认的 POSTGRES_PASSWORD 为强密码"
      exit 1
    fi
    ;;
  external)
    if [[ -z "${EXTERNAL_DATABASE_URL:-}" ]]; then
      log_error "DB_MODE=external 时，EXTERNAL_DATABASE_URL 为必填项"
      exit 1
    fi
    ;;
  *)
    log_error "无效的 DB_MODE: $DB_MODE（仅支持 bundled 或 external）"
    exit 1
    ;;
esac

# 2.5 解析并递增发布版本号（在同步代码前更新 VERSION 文件）
VERSION_FILE="${PROJECT_ROOT}/VERSION"
if [[ -f "$VERSION_FILE" ]]; then
  CURRENT_VERSION="$(tr -d '[:space:]' < "$VERSION_FILE")"
else
  CURRENT_VERSION="0.1.0"
fi

if [[ -n "$CLI_EXPLICIT_VERSION" ]]; then
  if [[ ! "$CLI_EXPLICIT_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$ ]]; then
    log_error "无效的版本号格式: $CLI_EXPLICIT_VERSION（示例: 1.2.3）"
    exit 1
  fi
  APP_VERSION="$CLI_EXPLICIT_VERSION"
elif [[ "$NO_BUILD" == true && -z "$CLI_BUMP_MODE" ]]; then
  # --no-build 时默认保持当前版本不递增，除非显式传了 --bump
  APP_VERSION="$CURRENT_VERSION"
else
  if [[ ! "$CURRENT_VERSION" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
    log_error "VERSION 文件格式非法: '$CURRENT_VERSION'（期望如 0.1.0）"
    exit 1
  fi
  VER_MAJOR="${BASH_REMATCH[1]}"
  VER_MINOR="${BASH_REMATCH[2]}"
  VER_PATCH="${BASH_REMATCH[3]}"

  case "$AUTO_BUMP_VERSION" in
    patch)
      APP_VERSION="${VER_MAJOR}.${VER_MINOR}.$((VER_PATCH + 1))"
      ;;
    minor)
      APP_VERSION="${VER_MAJOR}.$((VER_MINOR + 1)).0"
      ;;
    major)
      APP_VERSION="$((VER_MAJOR + 1)).0.0"
      ;;
    none)
      APP_VERSION="$CURRENT_VERSION"
      ;;
    *)
      log_error "无效的 AUTO_BUMP_VERSION: $AUTO_BUMP_VERSION（仅支持 patch / minor / major / none）"
      exit 1
      ;;
  esac
fi

if [[ "$APP_VERSION" != "$CURRENT_VERSION" ]]; then
  if [[ "$DRY_RUN" == true ]]; then
    log_warn "[DRY-RUN] 版本号将从 v${CURRENT_VERSION} 自动更新为 v${APP_VERSION}"
  else
    printf '%s\n' "$APP_VERSION" > "$VERSION_FILE"
    log_ok "版本号已自动更新: v${CURRENT_VERSION} -> v${APP_VERSION}"
  fi
else
  log_info "本次发布版本: v${APP_VERSION}"
fi

# 3. 抽象目标环境执行器（local vs remote）
if [[ "$DEPLOY_MODE" == "remote" ]]; then
  SSH_OPTS=(-p "$SERVER_PORT" -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new)
  if [[ -n "$SSH_KEY_PATH" ]]; then
    EXPANDED_KEY="${SSH_KEY_PATH/#\~/$HOME}"
    if [[ ! -f "$EXPANDED_KEY" ]]; then
      log_error "指定的 SSH 私钥文件不存在: $EXPANDED_KEY"
      exit 1
    fi
    SSH_OPTS+=(-i "$EXPANDED_KEY")
  fi
  REMOTE_TARGET="${SERVER_USER}@${SERVER_IP}"
  TARGET_DIR="$DEPLOY_DIR"
  ACCESS_HOST="$SERVER_IP"

  run_target() {
    ssh "${SSH_OPTS[@]}" "$REMOTE_TARGET" "$@"
  }
else
  TARGET_DIR="$PROJECT_ROOT"
  ACCESS_HOST="127.0.0.1"

  run_target() {
    bash -c "$*"
  }
fi

# 4. 检查目标环境 Docker / Compose
if [[ "$DEPLOY_MODE" == "remote" ]]; then
  log_info "正在检查远程服务器连接与 Docker 环境 (${REMOTE_TARGET}:${SERVER_PORT})..."
else
  log_info "正在检查本地 Docker 环境..."
fi

if [[ "$DRY_RUN" == true && "$DEPLOY_MODE" == "remote" ]]; then
  log_warn "[DRY-RUN] 跳过远程 SSH 连接与环境检查"
  DOCKER_BIN="docker"
else
  if ! run_target "command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1"; then
    log_error "目标环境未安装 Docker / Docker Compose v2，或无法连接"
    exit 1
  fi

  # 检测 Docker 执行权限（支持非 root 用户）
  DOCKER_BIN="docker"
  if [[ "$USE_SUDO" == "true" ]]; then
    DOCKER_BIN="sudo docker"
  elif [[ "$USE_SUDO" == "auto" ]]; then
    if ! run_target "docker info >/dev/null 2>&1"; then
      if run_target "sudo -n docker info >/dev/null 2>&1"; then
        DOCKER_BIN="sudo docker"
        log_warn "当前用户无直接操作 Docker 权限，已自动切换为 sudo docker"
      else
        log_error "当前用户 (${SERVER_USER}) 没有 Docker 权限。请在服务器上执行以下命令之一后重试："
        log_error "  1) 将用户加入 docker 组（推荐）：sudo usermod -aG docker ${SERVER_USER} && 退出重连"
        log_error "  2) 或配置免密 sudo"
        exit 1
      fi
    fi
  elif ! run_target "docker info >/dev/null 2>&1"; then
    log_error "当前用户 (${SERVER_USER}) 没有 Docker 权限，且 USE_SUDO=false。请执行: sudo usermod -aG docker ${SERVER_USER}"
    exit 1
  fi
  log_ok "Docker 环境与权限检查通过"
fi

# 5. 同步代码（仅 remote 模式需要）
if [[ "$DEPLOY_MODE" == "remote" ]]; then
  log_info "正在同步项目代码至 ${REMOTE_TARGET}:${TARGET_DIR}..."
  RSYNC_ARGS=(
    -az --delete
    --exclude='/.git/'
    --exclude='node_modules/'
    --exclude='.venv/'
    --exclude='/frontend/dist/'
    --exclude='/media/'
    --exclude='/backups/'
    --exclude='/backend/media/'
    --exclude='/backend/backups/'
    --exclude='/.env'
    --exclude='/.env.*'
    --exclude='/deploy/*.conf'
    --exclude='__pycache__/'
    --exclude='*.py[cod]'
    --exclude='.pytest_cache/'
    --exclude='.ruff_cache/'
    --exclude='/.idea/'
    --exclude='/.vscode/'
    --exclude='/.openidea/'
    --exclude='.DS_Store'
    -e "ssh ${SSH_OPTS[*]}"
  )

  if [[ "$DRY_RUN" == true ]]; then
    RSYNC_ARGS+=(--dry-run --itemize-changes)
    rsync "${RSYNC_ARGS[@]}" "${PROJECT_ROOT}/" "${REMOTE_TARGET}:${TARGET_DIR}/" || true
  else
    if ! run_target "mkdir -p '${TARGET_DIR}' 2>/dev/null && test -w '${TARGET_DIR}'"; then
      if [[ "$USE_SUDO" != "false" ]] && run_target "sudo -n mkdir -p '${TARGET_DIR}' && sudo -n chown -R \"\$(id -un):\$(id -gn)\" '${TARGET_DIR}'"; then
        log_warn "已通过 sudo 创建并授权部署目录: ${TARGET_DIR}"
      else
        log_error "当前用户 (${SERVER_USER}) 对目录 ${TARGET_DIR} 没有写权限。"
        log_error "解决方式："
        log_error "  1) 将 deploy.conf 中的 DEPLOY_DIR 改为用户目录，如 /home/${SERVER_USER}/aiNovel"
        log_error "  2) 或在服务器上授权：sudo mkdir -p ${TARGET_DIR} && sudo chown -R ${SERVER_USER}:${SERVER_USER} ${TARGET_DIR}"
        exit 1
      fi
    fi
    rsync "${RSYNC_ARGS[@]}" "${PROJECT_ROOT}/" "${REMOTE_TARGET}:${TARGET_DIR}/"
    log_ok "代码同步完成"
  fi
else
  log_info "本地模式：直接使用当前项目目录 ${TARGET_DIR}"
fi

# 6. 生成或更新目标 .env（保护已有密钥，缺失时自动生成）
log_info "正在生成/更新 ${TARGET_DIR}/.env 配置..."

# 在 external 模式下提供占位变量，避免 Compose 解析 db 服务定义时报错
EFFECTIVE_PG_USER="${POSTGRES_USER:-unused}"
EFFECTIVE_PG_PASSWORD="${POSTGRES_PASSWORD:-unused}"
EFFECTIVE_PG_DB="${POSTGRES_DB:-unused}"

if [[ "$DRY_RUN" == true ]]; then
  log_warn "[DRY-RUN] 将在 ${TARGET_DIR}/.env 写入配置 (DEPLOY_MODE=${DEPLOY_MODE}, DB_MODE=${DB_MODE}, DOCKER_NETWORK=${DOCKER_NETWORK:-<默认>})"
else
  if [[ -z "$JWT_SECRET" ]]; then
    JWT_SECRET="$(run_target "grep -E '^JWT_SECRET=' '${TARGET_DIR}/.env' 2>/dev/null | head -n1 | cut -d= -f2- || true")"
    if [[ -z "$JWT_SECRET" || "$JWT_SECRET" == "change-me" ]]; then
      JWT_SECRET="$(openssl rand -base64 48 | tr '+/' '-_' | tr -d '=')"
      log_info "已自动生成新的 JWT_SECRET"
    else
      log_info "保留目标环境已有的 JWT_SECRET"
    fi
  fi

  if [[ -z "$ENCRYPTION_KEY" ]]; then
    ENCRYPTION_KEY="$(run_target "grep -E '^ENCRYPTION_KEY=' '${TARGET_DIR}/.env' 2>/dev/null | head -n1 | cut -d= -f2- || true")"
    if [[ -z "$ENCRYPTION_KEY" || "$ENCRYPTION_KEY" == "change-me" ]]; then
      ENCRYPTION_KEY="$(openssl rand -base64 32 | tr '+/' '-_')"
      log_info "已自动生成新的 ENCRYPTION_KEY"
    else
      log_info "保留目标环境已有的 ENCRYPTION_KEY"
    fi
  fi

  ENV_CONTENT=$(cat <<EOF
# 由 deploy/deploy.sh 自动生成，请勿手动提交至版本库
APP_VERSION=${APP_VERSION}
POSTGRES_USER=${EFFECTIVE_PG_USER}
POSTGRES_PASSWORD=${EFFECTIVE_PG_PASSWORD}
POSTGRES_DB=${EFFECTIVE_PG_DB}
EXTERNAL_DATABASE_URL=${EXTERNAL_DATABASE_URL:-}
DOCKER_NETWORK=${DOCKER_NETWORK}

JWT_SECRET=${JWT_SECRET}
ENCRYPTION_KEY=${ENCRYPTION_KEY}

APP_PORT=${APP_PORT}
PUBLIC_BASE_URL=${PUBLIC_BASE_URL}
COOKIE_SECURE=${COOKIE_SECURE}
REGISTRATION_ENABLED=${REGISTRATION_ENABLED}
ALLOW_PRIVATE_AI_ENDPOINTS=${ALLOW_PRIVATE_AI_ENDPOINTS}

ADMIN_USERNAME=${ADMIN_USERNAME}
ADMIN_PASSWORD=${ADMIN_PASSWORD}

MEDIA_DIR=${MEDIA_DIR}
BACKUP_DIR=${BACKUP_DIR}
EOF
)
  if [[ -n "$EXTRA_ENV" ]]; then
    ENV_CONTENT="${ENV_CONTENT}"$'\n'"${EXTRA_ENV}"
  fi

  printf '%s\n' "$ENV_CONTENT" | run_target "cat > '${TARGET_DIR}/.env' && chmod 600 '${TARGET_DIR}/.env'"
  log_ok ".env 已更新"
fi

# 7. 组装 Docker Compose 命令并部署
COMPOSE_FILES=("-f" "docker-compose.yml")
TARGET_SERVICES=()

if [[ "$DB_MODE" == "external" ]]; then
  COMPOSE_FILES+=("-f" "docker-compose.external-db.yml")
  TARGET_SERVICES+=("app")
fi

if [[ -n "$DOCKER_NETWORK" ]]; then
  COMPOSE_FILES+=("-f" "docker-compose.network.yml")
fi

UP_ARGS=("up" "-d")
if [[ "$NO_BUILD" == false ]]; then
  UP_ARGS+=("--build")
fi

COMPOSE_CMD="${DOCKER_BIN} compose ${COMPOSE_FILES[*]} ${UP_ARGS[*]} ${TARGET_SERVICES[*]}"
PS_CMD="${DOCKER_BIN} compose ${COMPOSE_FILES[*]} ps"

if [[ "$DRY_RUN" == true ]]; then
  if [[ -n "$DOCKER_NETWORK" ]]; then
    log_warn "[DRY-RUN] 将检查/创建 Docker 网络: ${DOCKER_NETWORK}"
  fi
  log_warn "[DRY-RUN] 将执行: cd '${TARGET_DIR}' && ${COMPOSE_CMD}"
  exit 0
fi

# 检查并创建自定义 Docker 网络
if [[ -n "$DOCKER_NETWORK" ]]; then
  log_info "正在检查 Docker 网络: ${DOCKER_NETWORK}..."
  run_target "${DOCKER_BIN} network inspect '${DOCKER_NETWORK}' >/dev/null 2>&1 || ${DOCKER_BIN} network create '${DOCKER_NETWORK}'"
  log_ok "Docker 网络就绪: ${DOCKER_NETWORK}"
fi

# 确保持久化目录存在
run_target "cd '${TARGET_DIR}' && mkdir -p '${MEDIA_DIR}' '${BACKUP_DIR}'"

log_info "正在构建并启动容器..."
run_target "cd '${TARGET_DIR}' && ${COMPOSE_CMD}"

log_info "当前容器状态："
run_target "cd '${TARGET_DIR}' && ${PS_CMD}"

log_ok "部署完成！版本: v${APP_VERSION} (镜像: ainovel-app:${APP_VERSION}) | 访问地址: http://${ACCESS_HOST}:${APP_PORT}"

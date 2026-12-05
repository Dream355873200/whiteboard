#!/bin/bash
set -e

# =============================================================================
# SyncBoard (whiteboard) 生产部署脚本
# 支持两种模式：
#   1. 在线拉取 GitHub Release 产物并启动（支持公有/私有仓库）:
#        ./deploy.sh              # 部署最新 Release
#        ./deploy.sh v1.0.0       # 部署指定版本
#   2. 本地离线包模式（你手动从 Release 下载 tar.gz 上传到服务器同目录）:
#        ./deploy.sh --local
# =============================================================================

REPO="Dream355873200/whiteboard"
MODE="${1:-latest}"

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$PROJECT_DIR"

if [ ! -f ".env" ] && [ -f ".env.example" ]; then
    echo ">>> 未找到 .env，自动从 .env.example 生成默认配置（建议随后修改数据库密码）"
    cp .env.example .env
fi

if [ "$MODE" = "--local" ]; then
    echo ">>> 使用本地已上传的预编译压缩包部署..."
    if [ -f "whiteboard-release-linux-amd64.tar.gz" ]; then
        rm -rf web-dist
        mkdir -p web-dist
        tar xzf whiteboard-release-linux-amd64.tar.gz
        if [ -d "web" ] && [ -f "web/index.html" ]; then
            cp -r web/* web-dist/
            rm -rf web
        fi
    else
        if [ ! -f "backend-linux-amd64.tar.gz" ] || [ ! -f "frontend-dist.tar.gz" ]; then
            echo "错误: 当前目录未找到预编译包 (whiteboard-release-linux-amd64.tar.gz 或 backend-linux-amd64.tar.gz + frontend-dist.tar.gz)"
            exit 1
        fi
        tar xzf backend-linux-amd64.tar.gz
        rm -rf web-dist && mkdir -p web-dist
        tar xzf frontend-dist.tar.gz --strip-components=1 -C web-dist
    fi
else
    TAG="$MODE"
    GITHUB_TOKEN="${GITHUB_TOKEN:-$(printf 'protocol=https\nhost=github.com\n' | git credential fill 2>/dev/null | grep '^password=' | cut -d'=' -f2- || true)}"

    CURL_AUTH=()
    if [ -n "$GITHUB_TOKEN" ]; then
        CURL_AUTH=(-H "Authorization: token ${GITHUB_TOKEN}")
        echo ">>> 已检测到 GitHub Token（兼容私有仓库）"
    else
        echo ">>> 未检测到 Token，将以匿名方式访问公开 Release"
    fi

    if [ "$TAG" = "latest" ]; then
        echo ">>> 获取最新 Release 版本..."
        TAG=$(curl -fsSL "${CURL_AUTH[@]}" "https://api.github.com/repos/${REPO}/releases/latest" | grep '"tag_name"' | head -n 1 | sed -E 's/.*"([^"]+)".*/\1/')
        if [ -z "$TAG" ]; then
            echo "错误: 无法获取最新版本号，请确认已发布 Release，或私有仓库已配置 git credential / GITHUB_TOKEN"
            exit 1
        fi
    fi
    echo ">>> 部署版本: $TAG"

    RELEASE_INFO=$(curl -fsSL "${CURL_AUTH[@]}" "https://api.github.com/repos/${REPO}/releases/tags/${TAG}")

    get_asset_url() {
        echo "$RELEASE_INFO" | grep -B 3 "\"name\": \"$1\"" | grep '"url"' | head -n 1 | sed -E 's/.*"(https[^"]+)".*/\1/'
    }

    BACKEND_URL=$(get_asset_url "backend-linux-amd64.tar.gz")
    FRONTEND_URL=$(get_asset_url "frontend-dist.tar.gz")

    if [ -z "$BACKEND_URL" ] || [ -z "$FRONTEND_URL" ]; then
        echo "错误: Release ${TAG} 中缺少 backend-linux-amd64.tar.gz 或 frontend-dist.tar.gz"
        exit 1
    fi

    echo ">>> 下载后端预编译二进制..."
    curl -fL "${CURL_AUTH[@]}" -H "Accept: application/octet-stream" -o backend-linux-amd64.tar.gz "${BACKEND_URL}"

    echo ">>> 下载前端预编译静态资源..."
    curl -fL "${CURL_AUTH[@]}" -H "Accept: application/octet-stream" -o frontend-dist.tar.gz "${FRONTEND_URL}"

    echo ">>> 解压产物..."
    tar xzf backend-linux-amd64.tar.gz
    rm -rf web-dist && mkdir -p web-dist
    tar xzf frontend-dist.tar.gz --strip-components=1 -C web-dist
    rm -f backend-linux-amd64.tar.gz frontend-dist.tar.gz
fi

echo ">>> 构建轻量运行时镜像并启动容器..."
docker compose -f docker-compose.prod.yml up -d --build

echo ">>> 清理宿主机临时解压文件..."
rm -f syncboard-server
rm -rf web-dist

PORT_SHOW=$(grep '^EXPOSE_PORT=' .env 2>/dev/null | cut -d'=' -f2- || echo "8090")
PORT_SHOW="${PORT_SHOW:-8090}"
echo ">>> 部署完成! 访问地址: http://<服务器IP>:${PORT_SHOW}"
echo ">>> 查看状态: docker compose -f docker-compose.prod.yml ps"
echo ">>> 查看日志: docker compose -f docker-compose.prod.yml logs -f wb-app"

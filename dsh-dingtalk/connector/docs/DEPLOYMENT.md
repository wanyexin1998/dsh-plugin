# Connector 部署、启动、停止与恢复

本文只描述服务器侧 Connector 与既有 gateway 的部署；**不包含** Cellgent 接入，也不授权在 39/43 上执行。所有示例使用 `dsh.example.com` 等占位值。

39 的开席默认值、群聊策略和分范围回滚见[企业席位部署与验收记录](../../docs/operations/39-seat-rollout.md)。

## 0. 制品与固定版本

| 项             | 值                                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------- |
| Connector 版本 | `0.2.0`（协议 `1`）                                                                                                  |
| 插件版本       | `@wanyexin1998/dsh-dingtalk` `0.3.0-rc.1`                                                                            |
| DSH API        | `0.3.0-rc.1`（`web` profile）                                                                                        |
| DWS            | `1.0.66`，commit `f215043e676d6889e1ddce3464828d8b1ec40c31`                                                          |
| Linux 归档     | `dws-linux-amd64.tar.gz`，size `19396103`，SHA256 `27cd2821e1f6523d1eeaf5688c23502bddbdd858cf82e32c197853065418bef8` |
| Linux 二进制   | `dws`，size `58091152`，SHA256 `4ee71b2e1d1d4b888dd41dbda6193d213636971196f0641d4ef1c74d12b49607`，mode `0755`       |
| Node           | `^22.19.0 \|\| >=24.0.0`，镜像 `node:22-bookworm-slim`                                                               |

以上与 `enhancements/dws.lock.json`、`version.json`、`docker/Dockerfile` 的 `ARG` 由 `node scripts/check-pins.mjs` 交叉校验。镜像构建时先校验归档 SHA256，再校验唯一 `dws` 二进制的 SHA256，并实际执行 `dws --version` 匹配版本和 commit；任何不匹配都使构建失败。运行时不再下载、不更新、不依赖宿主全局安装。

## 1. 阶段一：预置制品（不启动任何对外服务）

```bash
cd dsh-dingtalk
node connector/scripts/check-pins.mjs
docker build -f connector/docker/Dockerfile -t dsh-dingtalk-connector:0.2.0 .
docker run --rm --entrypoint node dsh-dingtalk-connector:0.2.0 /app/lib/main.mjs version
```

镜像由两个 builder stage 组成：一是固定 DWS 下载/校验/安装，二是用 `connector/package-lock.json` 执行 `npm ci` 并从源码构建 Connector（`scripts/build.mjs` 会拒绝双 shebang 并实跑 `node lib/main.mjs version`）。因此干净检出、无宿主 `connector/lib`、无宿主 `node_modules` 也能构建；构建机需要访问 npm registry 与固定 DWS release URL（可用 `DWS_ARCHIVE_URL` 指向镜像，但 SHA256 仍由锁文件固定）。运行时镜像内容：非 root `10001:10001`、只读根文件系统可用、`/opt/dws/bin/dws`（root 所有、0555）、`/app/lib`、`/app/version.json`、`/app/dws.lock.json`、私有卷 `/var/lib/dsh-dingtalk-connector`、健康检查命令。模型/会话不进入 Connector。

镜像摘要由发布流水或人工记录：

```bash
docker inspect --format '{{index .RepoDigests 0}}' dsh-dingtalk-connector:0.2.0
# 部署模板要求用 digest 固定，例如 CONNECTOR_IMAGE=registry.example/dsh-dingtalk-connector@sha256:...
```

## 2. 阶段二：启动 Connector

```bash
cd dsh-dingtalk/connector/deploy
cp connector.env.example connector.env          # 填入 clientId/scope/origin，绝不提交
cp nginx-oauth.conf.example nginx-oauth.conf    # 按实际域名调整；compose 挂载 ./nginx-oauth.conf
mkdir -p /srv/dsh-tls && cp fullchain.pem privkey.pem /srv/dsh-tls/
export CONNECTOR_IMAGE=<pinned-by-digest>
export OAUTH_TLS_DIR=/srv/dsh-tls OAUTH_PUBLIC_PORT=443
docker compose up -d connector oauth-tls
docker compose exec connector node /app/lib/main.mjs health
```

- Connector 默认以 `unix` 传输监听私有卷内 `<callerId>/dsh.sock`；`oauth-tls` 通过 `network_mode: service:connector` 共享命名空间，Connector 只监听 `127.0.0.1:8787`，浏览器只经 HTTPS 代理访问。共享命名空间时端口发布写在 `connector` 服务上，代理服务不声明 `ports`；对外只暴露代理 TLS 端口，`8787`、管理面与业务 socket 均不发布。
- 默认 Compose 不包含任何机器人 Stream 服务；`gateway.compose.yaml` 使用 `profiles: ["robot"]`，未显式启用时不会启动。
- 反向代理必须设置 `X-Forwarded-Proto: https` 且 Host 与 `DSH_CONNECTOR_OAUTH_PUBLIC_ORIGIN` 完全一致；直连 HTTP、错误 Host、错误 Origin 均被拒绝（403）。
- 多个 Connector 共用一个 HTTPS 入口时，可在各自的 `connector.env` 设置唯一的 `DSH_CONNECTOR_OAUTH_TICKET_PREFIX`，例如 `example1_`。前缀由 6 至 64 个 ASCII 字母或数字和一个末尾下划线组成，区分大小写，显式空值或格式错误会阻止启动。代理按 `/dsh-dingtalk/start` 的 `t` 值前缀选择实例，原样转发完整票据，禁止记录查询串。前缀是公开路由标记，后接 32 字节随机数的 Base64URL 编码。省略该变量时沿用无前缀票据，事务 ID 和设备登录流程保持不变。

调用方（DSH）接入：把该调用方的 socket **目录** `<state>/sockets/caller-a` 挂载到调用方容器（例如 `/run/dsh-connector`），并设置：

```bash
DSH_DINGTALK_CONNECTOR_SOCKET=/run/dsh-connector/dsh.sock
DSH_DINGTALK_TRUSTED_ORIGINS=https://dsh.example.com
# 插件配置由部署方写入：{ "mode": "connector" }
```

挂载目录而不是单个 socket 文件，是因为 Connector 重启会重建 socket；目录挂载可让同一路径恢复，无需重启调用方容器。目录内只有该调用方的 socket，不包含其他调用方的 socket、admin socket 或私有状态卷。

- 默认 socket 目录 `0700`、socket `0600`；调用方必须与 Connector 使用相同 UID，或设置 `DSH_CONNECTOR_SOCKET_MODE=0660` 并用同一共享组（目录自动放宽为 `0750`），同时通过部署环境的 `--group-add` 让调用方进程加入该组。
- 只挂载 `<state>/sockets/<callerId>` 这一层的只读目录；不要挂载 `<state>/sockets`（会暴露其他调用方）、`<state>/admin`（管理面）或整个私有卷。

绑定创建：生产入口是管理面 `admin bind --caller <callerId> --corp <corpId> --user <userId>`（`POST /admin/v1/bindings`，admin token）。Cellgent 把该席位已经掌握的钉钉身份绑上，`callerId` 匹配 `^[a-z0-9][a-z0-9-]{1,62}$`。`admin test-bind` 只在 `DSH_CONNECTOR_TEST_IDENTITY=1` 时接受 `test-*` 合成身份，禁止用于真实用户。见 `docs/CELLGENT-INTERFACE.md`。

### 更新、重启和回退

保留私有卷。先确认没有执行中的授权或写操作。Compose 的 `init: true` 让容器的 PID 1 回收孤儿进程。用其他方式启动时也要提供 init，例如 `docker run --init`。修改 init 或镜像后必须重建容器。

`oauth-tls` 共享连接器的网络命名空间。先停代理，再重建连接器，健康检查通过后重建代理，避免代理仍指向旧的回环接口。其他同网授权转发服务按相同顺序处理。

```bash
docker compose stop oauth-tls
docker compose up -d --force-recreate --wait connector
docker compose up -d --no-deps --force-recreate oauth-tls
docker compose exec connector node /app/lib/main.mjs health
```

仅重启同一容器时也先停代理，重启连接器并等到健康后再启动代理。核对代理和连接器共享同一个网络命名空间。通过 HTTPS 访问不带票据的 `/dsh-dingtalk/start` 应得到 HTTP 400，若返回 502 则检查代理是否已重新加入连接器网络。此检查只验证入口和拒绝路径。另行确认既有业务 socket 可用，并在正常查询后检查容器中没有持续累积的 DWS 僵尸进程。回退时切换回原镜像摘要，保留原卷并按同样顺序重建。

停止：

```bash
docker compose stop        # 保留私有卷，授权可恢复
docker compose down        # 移除容器，保留命名卷
```

## 3. 阶段三：启用真实机器人接收（可选、独立）

```bash
cd dsh-dingtalk && pnpm run build && npm pack --pack-destination artifacts
docker build -f connector/deploy/gateway/Dockerfile -t dsh-dingtalk-gateway:0.3.0-rc.1 artifacts
cd connector/deploy
cp gateway/gateway.json.example gateway.json   # 填入 clientId/clientSecret/corpId/publicOrigin（不进 Git/镜像）
cp gateway/gateway.env.example gateway.env     # 进程环境；如 NODE_OPTIONS，可按需调整
export GATEWAY_IMAGE=dsh-dingtalk-gateway:0.3.0-rc.1
docker compose -f gateway.compose.yaml --profile robot up -d
```

`gateway.compose.yaml` 挂载 `./gateway.json` 与 `./gateway.env`，两者都必须先按上面的命令从示例文件生成；`gateway.json` 中的 `stateDirectory` 固定为容器内 `/var/lib/dsh-dingtalk-gateway`（对应独立命名卷），`publicOrigin`、`clientId`、`clientSecret`、`corpId` 需要操作者填写。

gateway 与 Connector 分进程、分状态目录、分权限；gateway 不保存个人 DWS Token，也不重造消息路由。默认不启动该服务，因此默认模板不会连接现有真实机器人 Stream，也不会替换机器人接收者。

## 4. 健康检查与诊断

- 容器健康检查：`node /app/lib/main.mjs health`（走 admin socket + admin token），成功打印 `{"ok":true,...}` 并退出 0。
- 业务面 `GET /v1/health` 只返回协议/版本，不含秘密。
- 诊断只收集：版本、协议、调用方数量、连接状态枚举、错误码；不收集 Token/Code/Keychain/业务正文。
- Connector 离线时插件状态为 `backend_not_ready`/`service_unavailable`，普通 DSH 对话仍可用；不会借用其他调用方的实例或默认账号。

### OAuth 代理日志

`nginx-oauth.conf.example` 用白名单 JSON 完成日志替代原始请求错误日志。Nginx 的 `error_log ... warn` 仍可能在连接拒绝、上游无效响应或超时时追加完整 request/upstream URL，因此本专用 OAuth server 的原始 `error_log` 定向到 `/dev/null`。这不关闭全部诊断：每个完成的请求仍向 stdout 输出时间、Nginx 生成的 `request_id`、固定阶段（`oauth_start` / `oauth_callback` / `other`）、粗粒度 `error_code`、HTTP/上游状态与耗时；全局启动/配置错误日志保留。

- 浏览器的 `X-Request-ID` 被覆盖，上游同名响应头被隐藏。响应和转发请求均使用同一个 Nginx 生成的 ID，操作者可用响应头在日志中定位单次失败。此 ID 不是 OAuth transactionId，也不标识用户；代理失败时不能据此声称已知道用户身份。
- `upstream_failed` 只代表 HTTP 502，可能是连接拒绝、连接中断或无效响应；`upstream_timeout` 代表 504。结合状态、连接/首包/总耗时及 Connector 健康检查定位，不把 HTTP 成功当成 OAuth 授权成功，不自动重放授权请求。
- 不记录原始请求行、路径、查询参数、Cookie、Authorization、Referer、Location、code、token 或其他凭据。未知路径只记录 `other`。不得临时打开原始/debug 请求日志来排障。
- 该保证针对专用代理及本模板；不要添加其他监听同端口的虚拟主机、额外 `access_log` / `error_log` 或未经检查的 include。外层负载均衡、Ingress、APM 和 Connector 的独立日志也必须采用相同的敏感数据限制。

回归检查（只使用合成请求和本机 fake upstream，不访问真实账号）：

```bash
cd dsh-dingtalk/connector
node --test tests/deploy.test.mjs
REQUIRE_NGINX=1 NGINX_BIN=/path/to/nginx node --test tests/nginx-logging.test.mjs
```

第二条要求 Nginx 1.27 系列（含 SSL/HTTP2 模块）与 OpenSSL，实跑 TLS 代理并捕获 stdout、stderr 和继承日志；覆盖原始错误日志泄漏正对照、502/503/504、302、未知 Host/无 SNI、404/413/414 及请求 ID 防伪。只缩短测试超时并替换本机端口/临时证书路径，不改日志策略。未设置 `REQUIRE_NGINX=1` 且缺少工具时测试明确跳过，不能视为运行验证。此测试不等于 Docker/Compose 或真实企业 OAuth 验收。

## 5. 出网与代理

DWS 子进程不继承宿主的任意环境变量，仅继承白名单变量与显式配置：

- 插件在 DWS 子进程中显式设置 `DO_NOT_TRACK=1`，阻止固定版本的 CLI 启动独立遥测进程。容器环境中的同名变量不透传。要更新此行为，需从修改后的源码重建连接器镜像。
- `DSH_CONNECTOR_PROXY_URL`（http/https 代理）会写入子进程的 `HTTPS_PROXY/HTTP_PROXY`（含小写形式）；`DSH_CONNECTOR_NO_PROXY` 写入 `NO_PROXY`。不设置时按直连处理，不默认全网放行。
- DWS API 走 HTTPS + MCP endpoint（`mcp.dingtalk.com`、企业 MCP 域名）与钉钉登录域名；必须允许这些出网目标。
- 现有 gateway 的 WebSocket/Stream 连接由 gateway 进程负责，与 Connector 分进程；其代理/直连能力按 gateway 现有实现单独核对，不由 Connector 代管。
- 本项目未在真实企业网络中验证代理链路；上线前需按实际网络逐项核对并在 Issue 记录结果。

## 6. 资源与并发

Compose 模板未强制 CPU/内存上限，可按部署规模设置 `deploy.resources.limits`。Connector 侧默认：每用户 1 个在途操作、8 个排队、5s 排队上限、15s 执行上限、256 KiB 输出上限（均可用 `DSH_CONNECTOR_*` 调整）。进程内存主要来自 DWS 子进程，建议每 Connector 实例 ≥ 512 MiB。

## 7. 已知限制

- 真实企业设备登录、IT 权限、真实双用户与真实机器人收发**未验证**；当前 Connector 流程测试使用契约型 fake CLI 模拟 `auth login --device`，真实固定 Linux DWS 另行校验。
- 没有在线自升级：升级必须重新构建镜像并重新固定 DWS/Connector 摘要。
- 不允许直接用 `latest` 标签部署；`check-pins` 会拒绝 Compose 中的 `:latest`。
- 测试 seam（`DSH_CONNECTOR_TEST_*`、`DSH_CONNECTOR_TEST_DWS_BINARY`、loopback 传输）只在显式测试模式下解析，生产部署不得设置。

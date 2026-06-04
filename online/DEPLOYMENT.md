# Bismarck Online 部署手册

本文档部署独立的 `online/` 应用。它只读取一份稳定的 V3 权重副本，不需要
运行或修改 `bismarck/`、`cppre/`、`deeplearn/`，也不会干扰正在运行的 V4 训练。

## 1. 架构

- Node.js 进程托管构建后的 React 页面、WebSocket、房间和裁判逻辑。
- 独立 Python 子进程常驻加载 `transformer_policy_stage2e_v3.pt`，处理人机房间的 V3 推理。
- V3 不可用、超时或英军初始布置时，服务自动回退规则 AI。
- Nginx 负责域名、HTTPS 和 WebSocket 反向代理。
- 房间状态写入 `/var/lib/bismarck-online/rooms`，发布新版本不会清除对局。

## 2. 服务器准备

以下示例适用于 Ubuntu 22.04/24.04，假设域名为 `game.example.com`。

```bash
sudo apt update
sudo apt install -y git nginx python3 python3-venv curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
sudo useradd --system --home /opt/bismarck-online --shell /usr/sbin/nologin bismarck
sudo mkdir -p /opt/bismarck-online/releases /opt/bismarck-online/models /var/lib/bismarck-online/rooms
sudo chown -R bismarck:bismarck /opt/bismarck-online /var/lib/bismarck-online
```

将域名的 A/AAAA 记录指向服务器公网 IP，并在防火墙开放 80/443。应用端口
4174 只需监听本机或由防火墙阻止公网直接访问。

## 3. 安装应用和 V3

首次发布：

```bash
sudo -u bismarck git clone --branch codex/online-neural-deploy \
  https://github.com/fuxiaoji/wargame.git /opt/bismarck-online/releases/first
sudo -u bismarck ln -sfn /opt/bismarck-online/releases/first/online /opt/bismarck-online/current
cd /opt/bismarck-online/current
sudo -u bismarck npm ci
sudo -u bismarck npm run build
sudo -u bismarck python3 -m venv /opt/bismarck-online/venv
sudo -u bismarck /opt/bismarck-online/venv/bin/pip install numpy==2.0.2
sudo -u bismarck /opt/bismarck-online/venv/bin/pip install torch==2.8.0 \
  --index-url https://download.pytorch.org/whl/cpu
```

从训练机器复制稳定的 V3 权重。不要复制正在训练或正在写入的 checkpoint：

```bash
scp deeplearn/checkpoints/transformer_policy_stage2e_v3.pt \
  your-server:/tmp/transformer_policy_stage2e_v3.pt
sudo mv /tmp/transformer_policy_stage2e_v3.pt /opt/bismarck-online/models/
sudo chown bismarck:bismarck /opt/bismarck-online/models/transformer_policy_stage2e_v3.pt
sudo chmod 0444 /opt/bismarck-online/models/transformer_policy_stage2e_v3.pt
```

模型不提交到 GitHub。线上服务读取只读副本，训练目录继续独立演进。

## 4. 配置 systemd

复制 `.env.example` 为 `/etc/bismarck-online.env`，至少修改域名：

```bash
sudo cp /opt/bismarck-online/current/.env.example /etc/bismarck-online.env
sudo chmod 0640 /etc/bismarck-online.env
sudo cp /opt/bismarck-online/current/deploy/bismarck-online.service.example \
  /etc/systemd/system/bismarck-online.service
sudo systemctl daemon-reload
sudo systemctl enable --now bismarck-online
```

默认使用 CPU 推理，避免与训练 GPU 争抢资源。只有服务器有独立 GPU 时才将
`BISMARCK_AI_DEVICE=cpu` 改为 `cuda`，并按 PyTorch 官方方式安装对应 CUDA 版本。

检查：

```bash
curl http://127.0.0.1:4174/api/health
sudo journalctl -u bismarck-online -n 100 --no-pager
```

健康检查的 `ai.active` 应为 `v3`、`ai.ready` 应为 `true`。若为 `rule`，服务仍可玩，
但应通过 `journalctl` 检查权重路径、Python 环境和依赖。公网健康检查不会暴露
服务器绝对路径或详细异常。

## 5. 配置域名、WebSocket 和 HTTPS

编辑 `deploy/nginx.conf.example` 中的 `game.example.com`，复制并启用：

```bash
sudo cp /opt/bismarck-online/current/deploy/nginx.conf.example /etc/nginx/sites-available/bismarck-online
sudo ln -s /etc/nginx/sites-available/bismarck-online /etc/nginx/sites-enabled/bismarck-online
sudo nginx -t
sudo systemctl reload nginx
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d game.example.com
```

同时将 `/etc/bismarck-online.env` 的 `BISMARCK_ALLOWED_ORIGINS` 改为最终 HTTPS
域名，重启服务后 WebSocket 会拒绝其他网页来源：

```bash
sudo systemctl restart bismarck-online
```

## 6. 发布、回滚与备份

每次发布使用新的 release 目录，不在运行目录中拉取或覆盖文件：

```bash
sudo -u bismarck git clone --branch codex/online-neural-deploy \
  https://github.com/fuxiaoji/wargame.git /opt/bismarck-online/releases/2026-06-04
cd /opt/bismarck-online/releases/2026-06-04/online
sudo -u bismarck npm ci
sudo -u bismarck npm run build
sudo -u bismarck ln -sfn /opt/bismarck-online/releases/2026-06-04/online /opt/bismarck-online/current
sudo systemctl restart bismarck-online
```

回滚时把 `current` 链接切回上一版本并重启。定期备份
`/var/lib/bismarck-online/rooms` 和 `/opt/bismarck-online/models`。

## 7. 验收

```bash
cd /opt/bismarck-online/current
BISMARCK_SMOKE_URL=http://127.0.0.1:4174 npm run smoke:v3
```

开发机器可用 `npm run smoke:v3:local` 自动启动 CPU-only 临时服务，同时验证
V3 玩家输入、真人双席位、隐藏信息和模型缺失时的规则 AI 回退。该命令只读取
稳定 V3，不使用训练 GPU。

然后用两台设备通过 HTTPS 域名：

1. 创建真人房间并用房间码加入，确认双方动作同步。
2. 刷新双方页面，确认 seat token 自动重连。
3. 分别创建玩家德军和玩家英军的人机房间。
4. 检查英军视角看不到未公开的德军坐标，德军视角看不到暗置英军身份。

## 8. Git 与训练进度隔离

- 在线功能只改 `online/`，用 `codex/online-neural-deploy` 分支维护。
- 训练继续留在原工作树和原进程；不要为发布切换训练工作树的分支。
- 发布提交只暂存 `online/`，不要使用 `git add .`。
- V3 权重用文件复制或制品存储发布，不进入 Git。
- 新模型通过新文件名上线，健康检查通过后再修改环境变量并重启；不要覆盖运行中的权重文件。

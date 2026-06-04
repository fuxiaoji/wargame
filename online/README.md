# 击沉俾斯麦号 Online

独立公网联机版。这个目录专门服务玩家网页联机和人机对战，不依赖主项目的训练流程。

人机模式默认加载训练完成的 Transformer Policy V3。V3 不可用或推理超时时，
服务会自动回退本地规则 AI，真人联机不受模型状态影响。

## 本地开发

```bash
cd online
npm install
cp ../deeplearn/checkpoints/transformer_policy_stage2e_v3.pt models/
npm run server
npm run dev
```

上面的复制操作只在模型文件没有被训练进程写入时执行。也可通过
`BISMARCK_AI_CHECKPOINT` 指向其他稳定只读副本。开发前端默认通过 `/ws`
代理到 `http://localhost:4174`。

## 生产部署

```bash
cd online
npm install
npm run build
npm run start
```

默认监听 `0.0.0.0:4174`，同一个服务会托管 `dist/` 静态文件和 `/ws` WebSocket。

常用环境变量：

```bash
PORT=4174
BISMARCK_ALLOWED_ORIGINS=https://your-domain.com
BISMARCK_ROOM_DIR=/var/lib/bismarck-online/rooms
BISMARCK_AI_MODE=v3
BISMARCK_AI_CHECKPOINT=/opt/bismarck-online/models/transformer_policy_stage2e_v3.pt
BISMARCK_AI_PYTHON=/opt/bismarck-online/venv/bin/python
BISMARCK_AI_DEVICE=cpu
```

反向代理时需要转发 WebSocket，例如 Nginx 将 `/ws` 设置 `Upgrade` / `Connection` 头，并把普通 HTTP 请求也代理到同一端口。

完整的 Ubuntu、systemd、Nginx、HTTPS、V3 权重和发布回滚步骤见
[`DEPLOYMENT.md`](./DEPLOYMENT.md)。

## Windows Junction 提示

如果仓库路径是 junction，Vite 可能在链接路径下构建失败。请进入真实目录运行 `npm run build`，例如 `G:\wargame\online`。

# Online 待办

## 初始化

- [x] 创建独立 `online/` 子项目
- [x] 复制 TS 游戏引擎到 `online/src/engine`
- [x] 新建独立 `agent.md` / `todo.md` / `havedone.md`

## 联机服务器

- [x] 房间码创建与加入
- [x] 德军/英军席位 token
- [x] WebSocket 状态同步
- [x] 服务器权威执行动作
- [x] 房间 JSON 落盘与启动恢复
- [x] 按阵营脱敏视图
- [ ] 房间过期清理
- [ ] 更完整的公网限流与日志

## 前端

- [x] 首页：创建房间、加入房间、人机入口
- [x] 对局页：房间码、阵营、在线状态
- [x] 地图与基础操作面板
- [x] localStorage 重连
- [ ] 更精致的移动/布置交互
- [ ] 移动端布局优化

## 人机

- [x] 本地规则 AI 托管
- [x] 训练完成的 Transformer Policy V3 在线推理
- [x] V3 不可用、超时和英军布置阶段自动回退规则 AI
- [x] 每个房间独立维护 V3 历史帧
- [x] 玩家德军 vs AI 英军
- [x] 玩家英军 vs AI 德军
- [ ] AI 难度选项

## 部署与测试

- [x] `npm run check`
- [x] `npm run build`
- [x] V3 CPU WebSocket 玩家输入冒烟测试
- [x] systemd / Nginx / HTTPS / 回滚部署文档
- [ ] 服务器域名 + HTTPS + 反向代理测试
- [ ] 双设备公网联机完整局测试

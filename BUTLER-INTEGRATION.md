# 依赖沙盒 × Super-agent 自动化私人管家 — 集成说明

本 fork 把第三份方案文档《Super-agent 与依赖沙盒结合·自动化私人管家》落地：depgraph 当「现实底座」，Super-agent 当编排主干，执行器 worker 带 depgraph 工具做诊断与拟案。基于公开 MIT 原型 `deepseek-ai/dsh-superagent-prototype`（v0.1.0）修改，部署在笔记本 `~/dsh-superagent-prototype`，profile `superagent`，面板 `127.0.0.1:3082`。

## 闭环

```
depgraph 扫描 → events.jsonl（幂等事件流）
   → Depgraph Source 轮询读文件（文件 IPC，跨 profile，无环回 HTTP、无凭据）
   → Trigger（bot，stable id=event_id，thread=受影响节点）
   → Engine 准入（bots 名单 + scope observed）→ Eval（模型评估，ops 规则）
   → accept → Ticket → Executor worker（带 depgraph 工具 + shell）
   → 诊断/拟案 → orchestrator_report → Channel 回写 butler-replies.jsonl
```

## 改动清单

### Super-agent 原型（本 fork）
- **`src/sources/depgraph.ts`（新增）**：Depgraph Source。读 `events.jsonl`（`observed_at` 为毫秒时间戳），按 severity 过滤（默认 critical/warning），cursor 幂等重读；bot Trigger；Channel 回写本地 notices；Policy 默认把 `depgraph` 列入 bots；environment 注册节点/事件/revision 变量。
- **`src/app/setup.ts`（B 本地模式）**：`resolve()` 当「GitHub 未就绪 + 有本地来源启用」时解析本地 deployment（repository/github 置空），跳过 GitHub 账号探针；`checkAccounts()` 对非 GitHub/Feishu 来源直接返回。**无本地来源时原 GitHub 要求不变**（向后兼容）。
- **`src/infra/environment.ts`**：`writeEnvironment`/`verifyEnvironment` 按 `github.cli` 是否为空分支——本地模式 gh shim 失败提示、gitconfig 不写 GitHub credential helper、verify 跳过。
- **`src/kv.ts`**：`KV.depgraph.since`（毫秒 cursor）。
- **`cordis.patch.yml`**：insert `dsh-superagent-depgraph`（默认 disabled）；worker preset 加 `depgraph` 插件行（权威 sshConfig + `bootScanIfOlderHours:100000` + `scanEveryHours:0` + laya 关），让 worker 有 depgraph 工具且**不会用默认 `~/.ssh/config` 重扫污染共享图谱**。
- **`tsdown.config.ts` / `package.json`**：`depgraph-watch` 构建入口 + export。
- **`scripts/dsh-superagent`**：进程检测接受 node v24 的主线程 comm `MainThread`（`SERVICE_COMM`），否则 workspace 启动的服务识别不到。
- **`tests/depgraph.spec.ts`（新增 11）/ `tests/bundle-patch.spec.ts`（更新 insert 列表）/ `docs/007-architecture.md`（模块+测试表）**。

### depgraph（1.10.1，独立公开仓同步）
- **`lib/http.js`**：路由注册幂等——同进程多实例共享 connection 时，重复 exact 路由跳过而非抛错（worker preset + profile 级共存）。
- **`test/http.test.mjs`（新增 2）**。

## 安全边界（用户已授权 full-access，删除红线保留）
- worker 以 `danger-full-access` 跑操作者 OS 用户（用户明示授权，不降级）。
- **删除/破坏性操作必须人工确认**：ops 规则指令 + depgraph `gate`/`ask` 工具层强制（gate 从不自动执行删除）。真机验证：worker 对测试夹具事件「未执行任何变更、未删除任何对象」。
- worker 不自动扫描（auto-scan 全关）；手动 scan 也用权威 sshConfig，不会污染图谱。

## 运行
- `~/.local/bin/dsh` 包装器：直接 `exec node --import tsx/esm apps/cli/src/bin.ts`（单进程，从 `/etc/environment` 读 `X_API_KEY`，无凭据字面量）。
- profile patch：webserver 3082 + stateDir `~/.dsh/state/superagent` + 禁 GitHub 插件 + 启 Depgraph 插件 + depgraph 只读配置 + 模型 provider（tokeniq，apiKeyEnv）+ `butler.panelUrl` 指公网 /sa/。
- `python3 scripts/dsh-superagent start|status|restart|stop --trusted-host <public-host>`（tmux session `dsh-superagent`）。**公网暴露必须带 `--trusted-host`**：DSH `/api` 浏览器信任围栏只认 CLI 传入的 authority，缺了它公网 /api 与 WS 全 403。脚本已透传该参数（可重复；默认读环境变量 `DSH_SUPERAGENT_TRUSTED_HOST`，空格分隔）。
- 管理 API `http://127.0.0.1:3082/orchestrator/api/`（头 `x-orchestrator-request: 1`，同源；sameOrigin 只认回环 Host）。

## 公网入口（自备反向代理，零 DNS/证书/frp 改动）
- `https://<public-host>/sa/` → Super-agent 管家 UI；`/web/` → 原 web；根路径按 `dsh_profile` cookie 选上游（默认 web）。两层门禁（激活码+账号）不变。
- 反向代理（自备）：SA 上游常量 + `upstreamFor(req)` + `liveToken(sa)`（superagent token 取最新 artifact 日志，重启轮换自愈）+ `/sa`、`/web` 切换路由 + WS 同选 + **仅 `/orchestrator/*` 把 Host/Origin 归一到 `127.0.0.1:<port>`**（过 sameOrigin；代理层已认证，自定义头防 CSRF）。其余路径保留原始 Host（DSH 会话 cookie 绑定外部 host:port）。
- depgraph 管家页「跟管家对话」→ `butler.panelUrl`（两 profile 均配 `https://<public-host>/sa/`）。
- 取舍：cookie 全浏览器共享，多标签最后切换的 profile 对 API 层全局生效；单用户可接受。
- 回滚：gate.js 换回备份即恢复单上游；superagent 去掉 --trusted-host 即回纯内网。

## 验证
- Super-agent 全套 **1206 过 / 2 原型自带失败**（git 中文 locale 断言 + feishu health 时序竞态，均环境伪影，非集成 bug）；新增 depgraph 11 全过。
- depgraph **299/299**。
- 真机闭环：事件→Trigger→Eval accept→Ticket→worker 用 depgraph+bash 独立核查→干净 ready 报告（正确识别测试夹具、零删除）。
- 真浏览器面板（同端口隧道）：概览/来源/触发/评估/执行/设置渲染真实工单与评估。
- **公网真浏览器（Playwright）**：/sa/ 进管家（orchestrator 200，0 控制台错误）；/web/ 回 web；「跟管家对话」新标签落管家；公网新会话真实对话 49s 完整回复（技能框架 C1/C4/C16 生效，0 失败）。
- 共享图谱恢复并保护：节点/边数与线上主机清单一致（示例：host-a / host-b / host-c）。

## 单 DSH 合并（方案 A）
- **形态**：管家编排器进 web profile，单进程全插件+管家。worker 本就是进程内会话（`worker-<ticketId>`），合并零代码改动——只加 web package.json 依赖/bundle（`dsh-superagent: link:~/dsh-superagent-prototype`）+ patch 三条目（stateDir 沿用 `~/.dsh/state/superagent`、github 禁、depgraph-watch 启）。
- **继承**：工单/策略/KV 游标全在 stateDir，合并即继承（depgraph 340 events/0 new，无洪泛）；主 Session 与 web 会话同库可见。
- **入口**：公网 /sa/ 与 /web/ 同落合并 web（gate /sa/ 发 web cookie）；panelUrl 不变。
- **回滚**：去掉 web 三条目+依赖/bundle → `scripts/dsh-superagent restart --trusted-host <public-host>` 恢复独立 3082；反向代理的 `superagentMerged` 标志置 false（合并期代理一律落 web，旧 superagent cookie 无害化）。
- **坑**：①companion LAN 配对占 0.0.0.0:3083/3084（沙盒选端口避开）；②patchReload live 偶发 webserver 双绑 EADDRINUSE（一次性设置写触发 reload）→干净重启即愈；③新 stateDir 冷启动需 PUT settings/source:depgraph 持久化才进 B 本地模式（沿用旧 stateDir 无此步）。
- **既有待办**：no-allowed（来源名单空）+32 旧评估超时=合并前既有的策略调优项。

## 自主恢复 + 监管归位（2026-11-24，用户选「2」调优）
- **准入**：policy.sources.depgraph.allowed 加扫描器（bot 强度不变仍 inferred）；32 旧评估超时 dismiss；系统问题 33→0。eval auto + ops 规则原已配。
- **暂停令**：12:43 人工停漂移工单被 eval 读作自主诊断暂停（ignoredFromCard）→主 Session 写入用户解除授权后恢复。教训：人工 stop 会被模型当持续指令，恢复自主须显式解除。
- **活体闭环**：3 张自主工单全 ready（demo 重评/合成证书/真实漂移），worker 零删除零扫描；漂移 worker 产出 findings/plan/evidence/analyze，定位 nginxDirs 空数组 bug（→depgraph 1.11.1）与 systemd crash-loop。
- **监管**：dsh-web/dsh-gate 均归 systemd 单元（本就配置正确：web append 写 dsh-web.log）；tmux/nohup 重复进程是 crash-loop 根因，已清除。重启=`systemctl restart dsh-web dsh-gate`（root）。服务脚本 stop/start 仅用于回滚分离形态。
- 小已知项：worker 结束清理 stopBackground 偶发 AggregateError（工单不受影响，观察中）。

## 已知非目标
- 自动合并/PR（GitHub 编码执行器路径）不启用——管家走本地诊断拟案。
- 2 个原型基线测试失败为环境敏感（git locale / feishu 时序），未在本 fork 修（超出管家范围）。
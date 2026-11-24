# FORK-NOTES — 本 fork 相对上游的改动清单

**上游**：`deepseek-ai/dsh-superagent-prototype`（公开 MIT，v0.1.0）。
**性质**：这是上游代码的 fork。编排器、执行器、准入逻辑、GitHub/飞书来源、前端 UI 均保持上游原样；下列改动只增加"本地模式 + 依赖沙盒事件源"的适配，不与上游合并。

## 改动清单

| 文件/位置 | 改动 | 为什么 |
|---|---|---|
| `src/app/setup.ts` | 部署解析加本地分支：没有 GitHub 账号、且存在已启用的非 GitHub/飞书来源时，走本地 deployment（repository 为空）；否则保持上游原逻辑 | 本地单机部署无需 GitHub |
| `src/infra/environment.ts` | `gh` shim / gitconfig / verifyEnvironment 按 `github.cli` 为空走降级分支并给出明确原因 | 避免"缺 gh 就起不来" |
| `src/sources/depgraph.ts`（新增） | Depgraph 事件源：轮询依赖沙盒插件写出的 `events.jsonl`（文件即接口，无网络、无凭据），把扫描事件变成 inferred 候选；回写 `butler-replies.jsonl`（幂等、容量上限、原子写） | 把依赖图谱扫描事件接成管家的输入 |
| `src/kv.ts` | `depgraph.since` 游标 | 事件增量消费 |
| `tsdown.config.ts` + `package.json` | 新构建入口 `depgraph-watch` 及其导出 | 构建/加载 |
| `cordis.patch.yml` | 插入 `dsh-superagent-depgraph`（默认关闭，profile 里启用）；worker 预置增加 depgraph 工具行（禁自动扫描、分类器关闭、显式 sshConfig） | 让执行器能做只读诊断 |
| `scripts/dsh-superagent` | 进程识别兼容 node v24 的 `MainThread`；新增 `--trusted-host` 透传（可重复，默认读 `DSH_SUPERAGENT_TRUSTED_HOST`） | 进程识别；经反向代理公开时 DSH 的 `/api` 浏览器信任围栏必需 |
| `tests/depgraph.spec.ts`（新增 11 用例）+ `tests/bundle-patch.spec.ts` | 事件源回归 + 预置断言更新 | 回归覆盖 |
| `docs/007-architecture.md` | 模块/测试/插件行更新 | 文档对齐 |
| `BUTLER-INTEGRATION.md` | 集成说明（架构、运行、验证、回滚） | 文档 |

## 关于本仓库的数据

- 仓库内**没有任何凭据**：模型密钥从环境变量读取（见 profile 示例的 `apiKeyEnv`），反向代理的配置与凭据不在此仓库。
- 公开树中的主机名一律用示例值（`<public-host>`、`host-a` 等），个人路径已移除或替换为 `~` 形式。
- 自行部署时请按你的环境改写 `cordis.patch.yml` 里的 `stateDir`、`sshConfig` 与模型 provider。

## 构建与运行

```bash
corepack pnpm install
corepack pnpm build
# 在目标 DSH profile 的 package.json 中 link 本目录，并在 profile patch 里配置：
#   - id: dsh-superagent
#     config: { stateDir: <你的状态目录> }
#   - id: dsh-superagent-github   { disabled: true }
#   - id: dsh-superagent-depgraph { disabled: false }
python3 scripts/dsh-superagent start        # 本地运行；经反向代理公开时加 --trusted-host <public-host>
```

详见 `BUTLER-INTEGRATION.md`。
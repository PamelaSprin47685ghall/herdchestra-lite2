# Herdchestra Lite2

**版本 14.0.0 · 在 OMP 会话里由一个 Steward 协调工作。**

Steward 先接收就绪报告，再派工。它不开孙级 scope，也不用管路径或
显式等待某个 Worker。适合并行的工作就并行；没活可派、还有异步单在跑，
就停下来等下一张回执，不消耗模型回合轮询。

## 两种 scope，一个派工工具

| 调用 | 行为 |
|---|---|
| `todo({mode: "async", task: "写边界测试"})` | 从当前上下文派一个直属 Worker；交回报告，不并入整个会话 |
| `todo({mode: "sync", task: "查清公开契约"})` | 同一个 Steward 会话进入调查模式；异步结果排队，不插播 |
| `break({report: "完成情况与证据"})` | Worker 交卷；同步调查则回到外层调度 |
| `continue({report: "已知事实与下一步", turns: 7})` | 压缩现有上下文并请求下一轮额度，不结束 scope，也不清累计花费 |

原生工具和 `api.*` 调用的语义相同。`todo` 是派工入口，不是待办清单。
预算超出仍会执行并记为 `panhandle`；基本做完就直接 `break`，未完才
`continue`。只有 Steward 能派工。宿主拒绝 Steward 的写入工具；外层
调用原本允许的 `read` 或 `bash` 会照常返回结果并提示回到正确的 scope。
普通 Bash 仍按宿主审批规则工作，不把这里的调度纪律当文件系统沙箱。

## 启动

在本仓库使用 OMP 19.4.5、Bun 1.4.4 或以上版本：

```bash
bun install --frozen-lockfile
mkdir -p host-omp/node_modules
ln -s ../.. host-omp/node_modules/herdchestra-lite2
omp --extension "$PWD/host-omp/src/main.mjs"
```

在 OMP 中用宿主原有的 `/goal`（或 TUI 的 `--goal`）启动目标。
还有异步单在跑时，模型尝试完成 Goal 会先自然停下，结果回来再接着走；
真正的目标完成仍由 OMP 处理。不再需要 `/herd-goal`。
旧的 13.x 会话可用 `HERD_STEWARD_14=0` 收尾，不在途中切换协议。

### Web 控制台（可选）

Web 静态资源不在 Git 仓库中，需要本地构建一次。构建依赖 DeerFlow 前端子模块：

```bash
git submodule update --init --recursive
(cd host-omp-ui/web && bun run install:safe)
(cd host-omp-ui && bun run build:web)
(cd host-omp && bun install)
omp plugin link .
```

重启会话后输入 `/web`，会显示本地 URL。若之前已用 `omp plugin install` 装过同一插件，先用 `omp plugin uninstall herdchestra-lite2` 移除，避免同一插件出现两份。

## 验证

```bash
bun test tests
bun run lint
# Linux PTY，无外网、无生产凭据、无付费模型调用
bash scripts/smoke-steward-offline.sh "$(command -v omp)"
LITE2_FIXTURE_CASE=async bash scripts/smoke-steward-offline.sh "$(command -v omp)"
```

详见 [14.0 协议](docs/v14-steward.md) 和 [变更记录](CHANGELOG.md)。
宿主接线见 [host-omp/README.md](host-omp/README.md)，Web 桥接见
[host-omp-ui/web/README.md](host-omp-ui/web/README.md)。

## 许可与第三方声明

Herdchestra 采用[最终用户许可协议](LICENSE)：允许内部个人或商业使用；禁止再分发、转售、反向工程，或用于开发竞争产品。**源码可见，但不是开源软件。**

产品复用了 DeerFlow 的 MIT 许可 UI 组件与品牌素材，第三方声明见 [NOTICE](NOTICE) 与 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)。本项目是独立二次开发，与 DeerFlow 项目及其作者无隶属、赞助或背书关系。

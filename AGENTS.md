# 产品 monorepo

- 使用 Bun 管理依赖并运行 TypeScript。CLI 使用 Bun + TypeScript。
- `web/` 只提供检测和只读参考库页面；采样在 `cli/`，算法在 `shared/`，数据在 `data/`，固定评估集在 `holdout/`。
- 产品构建不得依赖本目录之外的文件。配置、锁文件和部署入口放在本目录。
- 不新增测试文件，除非用户明确要求。变更后运行 `bun run typecheck` 和 `bun run build`。
- 界面改动遵守 `web/design.md`；编写或修改 design.md、按它实现或审查页面时，使用 `.agents/skills/ikadesign3/` 的 `ikadesign3` skill。design.md 只写呈现方式，功能、字段和阈值留在代码与文档页。
- 文档站在 `docs/`（Fumadocs），内容在 `docs/content/docs/`，每页有中文 `页面.mdx` 与英文 `页面.en.mdx`；由 `worker/openapi.json` 生成的代理 API 参考页只有一个版本。用户可见的功能或数据变更同步更新两种语言的页面；README 只保留概览和文档入口。
- 参考库模型标签的数字版本使用小数点（如 `claude-opus-5.5`），不要写成 `claude-opus-5-5`；`claude-haiku-4-5-20251001` 的展示/参考标签固定为 `claude-haiku-4.5`。API 请求型号和原始采样证据保持上游原值。
- 只有用户要求采集或检测上游时才请求模型 API。入库请求本身包含采集该模型固定评估组的授权。
- 修改评分代码后运行 `bun run holdout:evaluate`，查看 `holdout/report/latest.md` 的覆盖率、识别结果和与上次报告的变化。
- `holdout/` 只用于评估，不得进入参考库、模型中心或校准。采样和评估都保留失败与旧尝试，不按识别结果挑选回答。

## 入库工作流

下文以新模型 `<label>` 为例，`<batch>` 是批次目录名，格式为 `<label>-<渠道>-<推理档位>-<日期>`，如 `minimax-m4-openrouter-minimax-low-20261204`。API Key 只放环境变量。

1. **采样参考批次**。把批次写到 `data/collections/<batch>/`。这个目录已被 Git 忽略，归档包解压后也恢复到这个路径：

   ```sh
   bun run sample --baseurl … --api … --model … --label <label> --family … --family-name … \
     --channel … --response-model … --effort … --output-dir data/collections/<batch>
   ```

   - GPT 用 `--api responses`，Claude 用 `--api message`，其他模型沿用同族已有批次的协议。
   - Google 模型走 OpenRouter 的 Google Vertex，优先 `--channel openrouter/google-vertex/us`，并关闭回退；该路由不可用时换用其他 Vertex 路由，记录实际路由。用户指定渠道时以指定为准。
   - 36 道固定挑战必须全部成功。失败的题用 `--resume` 续采；逐题改提示词、改推理强度或采用截断回答，见 `docs/content/docs/cli/sampling.mdx`。
2. **入库**。先运行 `bun run enroll data/collections/<batch> --dry-run` 核对数量，再去掉 `--dry-run` 正式写入。入库会更新 `data/unified_reference.jsonl`，并用同一套 TypeScript 建库代码重建 `data/unified_bank.json`，不需要另外建库。
3. **重训**：`bun run retrain --data-dir ./data`。进度输出里的 `METRICS` 行记录嵌套留出的 Top-1、τ、NLL、ECE 和 AUC，写变更记录时要用到。
4. **评估旧评估组**：`bun run holdout:evaluate`。此时评估回答还没变，报告会按相同回答对比入库前后，列出哪些旧组的第一候选变了。这就是旧评估组的前后变化，记下来。
5. **采集新模型的固定评估组**。沿用固定挑战，两组各三条，渠道和推理参数与参考批次一致：
   - OpenRouter 模型：`HOLDOUT_MODEL=<label> OPENROUTER_API_KEY=… bun run holdout:collect`。目标型号、固定路由和推理档位都从参考批次自动推出。
   - 其他渠道：先在 `holdout/manifest.json` 的 `models` 里为它加一个目标，字段有 `label`、`api_model`、`canonical_slug`、`family`、`format`、`source_kind: "original-channel"`、`endpoint`（完整请求地址）、`source_channel`（与参考批次的渠道一致）、`trust_basis`，需要时再加 `reasoning_override: {"effort": …}`。然后运行 `HOLDOUT_MODEL=<label> HOLDOUT_API_KEY=… bun run holdout:collect`。
   - 失败的题加 `--retry-failed` 重采。
6. **再评估**：`bun run holdout:evaluate`，在 `holdout/report/latest.md` 查看新模型两组的识别结果。
7. **发布原始证据**。在本目录打包：

   ```sh
   tar --zstd -cf <batch>.tar.zst data/collections/<batch>
   tar --zstd -cf holdout-<label>.tar.zst holdout/raw-traces
   shasum -a 256 <batch>.tar.zst holdout-<label>.tar.zst
   ```

   维护者用 `gh release create <batch> <batch>.tar.zst holdout-<label>.tar.zst -R Ikaleio/lm-detector-collections` 发布；外部贡献者在 PR 里提供这两个包，由维护者转存。从公开链接下载核对 SHA-256 后，删除本地的 `data/collections/<batch>/` 和 `holdout/raw-traces/`。
8. **更新文档**。在 `docs/content/docs/reference/data.mdx` 和 `data.en.mdx` 的变更记录顶部加一条，写清以下内容：
   - 模型、请求型号、协议、渠道和推理参数；
   - 回答数，失败、截断和采用的情况；
   - 两个归档包的下载地址和 SHA-256；
   - 旧评估组的前后变化、新模型的识别结果，以及重训指标。
9. **检查并提交**。运行 `bun run sdk:generate`（数据变了，SDK 一致性测试数据要跟着更新），再运行 `bun run typecheck`、`bun run build`、`bun run sdk:check`。
   - 提交的文件：`data/` 下的参考、建库和检测器文件，`holdout/manifest.json`、`holdout/samples.jsonl`、`holdout/report/`，`sdk/conformance/`，以及文档。
   - 提交信息写成 `feat(data): enroll <Model> from <渠道>`。PR 里写明旧评估组的变化和新模型的识别结果。

已有模型换渠道时，重采它的评估组：先在 `holdout/manifest.json` 里把该目标的 `provider_override` 设为只用一个供应商（`only` 只写一项）、`allow_fallbacks: false`，再运行 `HOLDOUT_MODEL=<label> bun run holdout:collect --resample`。旧尝试保留，评估只取本轮第一条合格回答。只改个别题的推理档位时，在 `reasoning_revisions` 里记录样本 ID 和从第几次尝试开始生效。

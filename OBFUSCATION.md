# BPB 风格混淆构建

当前发布产物改为使用同机 `BPB-Worker-Panel` 的混淆方案，不再使用原来的 `javascript-obfuscator` 配置。

## 组成

- `scripts/obfuscate.mjs`、`scripts/harden-source.mjs`、`scripts/build-params.mjs`、`tools/cipher.mjs`：从本地 BPB-Worker-Panel 复制并适配（保留其源码说明）。
- `sensitive_words_auto.txt`：BPB 使用的敏感标记词表，用于混淆前的属性键/模板遮蔽。
- `harden.config.json`：edgetunnel 的体积预算（raw ≤ 620 KiB、zip ≤ 296 KiB）；首次候选已满足预算，字符串隐藏阈值为 `min=0`（全部非空字符串密文化）。
- `build.js`：edgetunnel 的发布入口，直接读取 `_worker.js.backup`。

## 流水线

1. `terser` 压缩但不改标识符名（`mangle: false`）。BPB 的 js-confuser 2.0 存在同名不同绑定的重命名问题，必须由 js-confuser 统一改名。
2. `harden-source` 用 Babel 把敏感属性键、模板字面量片段和未绑定的内置 `Proxy` 转成可密文化的字符串形态。
3. `js-confuser` 混淆标识符和结构，把所有字符串（含属性名）改成 ChaCha20 密文；每条字符串有独立随机 nonce，密钥每次构建随机生成。
4. 末尾追加独立的解密运行时；它不参与混淆，避免“解码器需要先解码自己”。
5. 生成 `_worker.js` 与 `worker.zip`，并在构建目录内保存本次构建的内部映射。

## 密钥与部署

默认且当前的发布构建使用 **env 模式**：

- 主密钥不在混淆产物中，由运行环境的 Worker Secret **`HARDEN_KEY`** 提供（base64 或 64 位 hex）。每次 `npm run build` 都会生成新密钥，重建后需同步更新 Secret。
- 构建日志只显示压缩和混淆的体积、耗时等结果，不输出密钥材料、内部输出路径或部署提示；密钥不由 Release 说明或资产列表展示。
- `.build/` 中间产物（含明文参考）被忽略；发布工作流只静默提交混淆产物及构建目录中的内部映射文件。
- 加载期（模块顶层）需要解码的字符串由内部映射中的 `initKeyBase64` 对应内联兜底密钥保护；它只覆盖无法延后到请求期的加载期载荷，主密钥仍只在部署环境。

edgetunnel 的适配点：请求入口 `fetch(request, env, ctx)` 会把当次 `env` 挂到 `globalThis.env`，供解码器读取 `HARDEN_KEY`；`scripts/obfuscate.mjs` 的隐藏谓词单独保留 `"env"` 属性名不加密，否则入口在取得密钥前就要先调用解密器，形成自举死锁。这只保留一个属性名，不暴露密钥或业务字符串。

## 构建

```bash
npm install
npm run build
# 或 Windows: build.bat
```

构建输出：根目录 `_worker.js`、`worker.zip`。不要用旧 `javascript-obfuscator` 生成的文件覆盖它们。

## GitHub 发布工作流

`.github/workflows/obfuscate-and-release.yml` 只处理本仓库内容（`workflow_dispatch` 手动触发），不再请求或合并上游：

1. `npm ci` 后直接对仓库内 `_worker.js.backup` 运行 `npm run build`，校验主密钥未嵌入产物。
2. 静默提交 `_worker.js`、`worker.zip` 及构建目录中的内部映射到 `main`。
3. 以明文源 SHA256 前 12 位为版本创建或覆盖 GitHub Release，仅上传 `worker.zip`、`_worker.js`、`_worker.js.backup`。

每次 Actions 构建都会生成新密钥并更新对应映射。仓库不再保留上游同步工作流、上游基线快照或旧合并产物，每次发布只使用本仓库文件。

## 安全边界

这层保护用于提高静态阅读、字符串搜索和自动化特征提取的成本，不是访问控制。拿到 Worker 运行时密钥的人仍可还原请求期字符串；混淆不能替代管理员鉴权、KV 权限或正式密钥管理。

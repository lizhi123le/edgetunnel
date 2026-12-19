'use strict';

/**
 * edgetunnel 发布构建。
 *
 * 明文入口：_worker.js.backup
 * 发布产物：_worker.js、worker.zip
 *
 * 混淆流程移植自同机 BPB-Worker-Panel（本地版本）：
 *   terser（只压缩、不 mangle）→ harden-source 敏感标记预处理
 *   → js-confuser（字符串全部改由 ChaCha20 密文承载）→ 追加独立解密运行时。
 *
 * 密钥默认外置：本次构建随机生成 HARDEN_KEY，写入 .build/last-build.json；
 * 产物只含保护加载期字符串的兜底密钥。部署时必须同步配置 HARDEN_KEY。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const SOURCE = path.join(ROOT, '_worker.js.backup');
const BUILD_DIR = path.join(ROOT, '.build');
const REFERENCE = path.join(BUILD_DIR, 'worker.reference.js');
const OUTPUT = path.join(ROOT, '_worker.js');
const ARCHIVE = path.join(ROOT, 'worker.zip');
const REPORT = path.join(BUILD_DIR, 'last-build.json');
const OBFUSCATE = path.join(ROOT, 'scripts', 'obfuscate.mjs');
const PRELOAD = path.join(ROOT, 'scripts', 'node-preload.mjs');

function fail(message) {
  throw new Error(message);
}

async function build() {
  fs.mkdirSync(BUILD_DIR, { recursive: true });

  const plaintext = fs.readFileSync(SOURCE, 'utf8');
  const { minify } = await import('terser');
  const minified = await minify(plaintext, {
    module: true,
    // 必须保留标识符：js-confuser 2.0 按名字解析绑定，与 terser 的作用域复用不兼容。
    mangle: false,
    output: { comments: false },
    compress: { dead_code: false, unused: false },
  });
  if (!minified.code) fail('terser 未生成代码');

  // 与 BPB 构建一致：去掉空行后交给 harden-source/js-confuser。
  const reference = minified.code.replace(/\n+/g, '');
  fs.writeFileSync(REFERENCE, reference, 'utf8');
  console.log(`明文预处理完成：${plaintext.length} -> ${reference.length} 字符（未做标识符压缩）`);

  const args = [
    '--import',
    pathToFileURL(PRELOAD).href,
    OBFUSCATE,
    `--config=${path.join(ROOT, 'harden.config.json')}`,
    '--one-line=true',
    REFERENCE,
    OUTPUT,
  ];
  const child = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, HARDEN_KEY_MODE: 'env' },
    stdio: 'inherit',
  });
  if (child.error) throw child.error;
  if (child.status !== 0) fail(`BPB 风格混淆失败，退出码 ${child.status}`);

  const worker = fs.readFileSync(OUTPUT, 'utf8');
  if (worker.trimEnd().includes('\n')) fail('混淆产物应为单行');
  if (!fs.existsSync(REPORT)) fail('缺少混淆报告 .build/last-build.json');

  const report = JSON.parse(fs.readFileSync(REPORT, 'utf8'));
  if (report.keyMode !== 'env') fail('构建未使用外置密钥模式');
  const keyMaterial = report.keyBase64;
  const keyBytes = Buffer.from(keyMaterial, 'base64');
  if (keyBytes.length !== 32) fail('HARDEN_KEY 不是 32 字节');
  if (worker.includes(keyMaterial) || worker.includes(keyBytes.toString('hex'))) {
    fail('产物意外包含主密钥');
  }

  const JSZip = require('jszip');
  const zip = new JSZip();
  zip.file('_worker.js', worker);
  const archive = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  fs.writeFileSync(ARCHIVE, archive);

  const check = new JSZip();
  const loaded = await check.loadAsync(fs.readFileSync(ARCHIVE));
  const names = Object.keys(loaded.files);
  if (names.length !== 1 || names[0] !== '_worker.js' || (await loaded.file('_worker.js').async('string')) !== worker) {
    fail('worker.zip 完整性校验失败');
  }

  console.log(`构建完成：_worker.js ${Buffer.byteLength(worker, 'utf8')} 字节；worker.zip ${archive.length} 字节`);
}

build().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});

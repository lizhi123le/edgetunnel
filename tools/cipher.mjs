/**
 * tools/cipher.mjs
 *
 * 混淆阶段使用的载荷密码唯一实现（single source of truth）。
 *
 * 设计要点（为什么长这样）：
 * - js-confuser 的 `stringConcealing` 解码器必须 **同步**（它被放在表达式位置调用），
 *   所以 WebCrypto 的 AES-GCM（异步）不可用；ChaCha20（RFC 8439）是标准同步流密码。
 * - 每条被隐藏的字符串都有自己随机的 8 字节 nonce，前缀在密文之前 → 不存在密钥流复用，
 *   同一个明文在不同位置不会产生相同密文。
 * - 密文以 base64 承载，生成的 JS 字符串字面量保持可打印且紧凑（裸字节会被转义成 \xNN，
 *   体积翻倍）。
 * - Worker 侧运行时（RUNTIME）**故意不含任何字符串字面量**：一旦含了，js-confuser 会把它
 *   也藏起来，解码器就必须先解码自己才能解码别人（自举死锁）。
 * - Node 侧的编码器由同一份 RUNTIME 源码求值而来，因此"构建期加密"与"线上解密"永不漂移。
 *
 * 与参考实现（MOD-Worker-Panel）的差别：仅命名与注释本地化，算法逐字保持一致
 * （已由 tools/cipher.test.mjs 的双向用例与外部向量覆盖）。
 */

import { randomBytes } from 'node:crypto';

const KS_NAME = '__bpbKS';
const DEC_NAME = '__bpbDEC';
const ENC_NAME = '__bpbENC';

/**
 * Worker 侧运行时。`__KEY__` 会被替换成 32 个数字的数组。
 * ENC 被专用标记包住，便于从最终产物里剥离（产物只需要解密）。
 */
const RUNTIME = `
function ${KS_NAME}(n8, len, key) {
  if (!key) {
    key = __KEY__;
  }
  var out = new Uint8Array(len);
  var st = new Uint32Array(16);
  var w = new Uint32Array(16);
  var ctr = 0;
  var o = 0;
  var i = 0;
  var j = 0;
  while (o < len) {
    st[0] = 1634760805; st[1] = 857760878; st[2] = 2036477234; st[3] = 1797285236;
    for (i = 0; i < 8; i++) {
      st[4 + i] = key[4 * i] | (key[4 * i + 1] << 8) | (key[4 * i + 2] << 16) | (key[4 * i + 3] << 24);
    }
    st[12] = ctr++;
    st[13] = n8[0] | (n8[1] << 8) | (n8[2] << 16) | (n8[3] << 24);
    st[14] = n8[4] | (n8[5] << 8) | (n8[6] << 16) | (n8[7] << 24);
    st[15] = 0;
    for (i = 0; i < 16; i++) w[i] = st[i];
    for (i = 0; i < 10; i++) {
      qr(w, 0, 4, 8, 12); qr(w, 1, 5, 9, 13); qr(w, 2, 6, 10, 14); qr(w, 3, 7, 11, 15);
      qr(w, 0, 5, 10, 15); qr(w, 1, 6, 11, 12); qr(w, 2, 7, 8, 13); qr(w, 3, 4, 9, 14);
    }
    for (i = 0; i < 16; i++) {
      var add = (w[i] + st[i]) >>> 0;
      var n = len - o;
      if (n > 4) n = 4;
      for (j = 0; j < n; j++) out[o + j] = (add >>> (8 * j)) & 255;
      o += n;
      if (o >= len) break;
    }
  }
  return out;
}
function qr(s, a, b, c, d) {
  s[a] = (s[a] + s[b]) >>> 0; s[d] = (s[d] ^ s[a]) >>> 0; s[d] = ((s[d] << 16) | (s[d] >>> 16)) >>> 0;
  s[c] = (s[c] + s[d]) >>> 0; s[b] = (s[b] ^ s[c]) >>> 0; s[b] = ((s[b] << 12) | (s[b] >>> 20)) >>> 0;
  s[a] = (s[a] + s[b]) >>> 0; s[d] = (s[d] ^ s[a]) >>> 0; s[d] = ((s[d] << 8) | (s[d] >>> 24)) >>> 0;
  s[c] = (s[c] + s[d]) >>> 0; s[b] = (s[b] ^ s[c]) >>> 0; s[b] = ((s[b] << 7) | (s[b] >>> 25)) >>> 0;
}
function ${DEC_NAME}(s) {
  var raw = atob(s);
  var n = raw.length;
  var all = new Uint8Array(n);
  var i = 0;
  for (i = 0; i < n; i++) all[i] = raw.charCodeAt(i);
  var n8 = new Uint8Array(8);
  for (i = 0; i < 8; i++) n8[i] = all[1 + i];
  var key = all[0] === 1 ? __INITKEY__ : __KEY__;
  var body = n - 9;
  var ks = ${KS_NAME}(n8, body, key);
  var out = new Uint8Array(body);
  var ascii = true;
  for (i = 0; i < body; i++) {
    var b = all[9 + i] ^ ks[i];
    out[i] = b;
    if (b > 127) ascii = false;
  }
  if (ascii) {
    var str = '';
    for (i = 0; i < body; i++) str += String.fromCharCode(out[i]);
    return str;
  }
  return new TextDecoder().decode(out);
}
/*ENC-START*/
function ${ENC_NAME}(str, kid) {
  var key = kid === 1 ? __INITKEY__ : __KEY__;
  var bytes = new TextEncoder().encode(str);
  var n8 = new Uint8Array(8);
  crypto.getRandomValues(n8);
  var ks = ${KS_NAME}(n8, bytes.length, key);
  var all = new Uint8Array(9 + bytes.length);
  all[0] = kid === 1 ? 1 : 2;
  all.set(n8, 1);
  var i = 0;
  for (i = 0; i < bytes.length; i++) all[9 + i] = bytes[i] ^ ks[i];
  var bin = '';
  for (i = 0; i < all.length; i++) bin += String.fromCharCode(all[i]);
  return btoa(bin);
}
/*ENC-END*/
`;

const ENC_BLOCK = /\/\*ENC-START\*\/[\s\S]*?\/\*ENC-END\*\//;

function keyLiteral(keyBytes) {
  return '[' + Array.from(keyBytes).join(',') + ']';
}

/** 部署侧 env 变量名：产物在这里取 ChaCha20 密钥（base64 或 64 位 hex，即 32 字节）。 */
export const ENV_KEY_VAR = 'HARDEN_KEY';

/**
 * env 模式随产物发布的密钥解析器。
 *
 * 为什么不能内联：产物是公开可下载的（BPB 面板本身把 worker 代码发给任何访问者），
 * 密钥内联时任何拿到产物的人都能还原全部一万多条载荷 —— 见 scripts/verify.mjs 的审计模式。
 *
 * 为什么不用字符串字面量：js-confuser 会把产物里的非空字面量也藏起来，而这段代码是
 * **混淆之后**追加的，一旦含字面量就得先解码自己（自举死锁）。所以错误消息用
 * String.fromCharCode 拼，env 变量用点号访问（`globalThis.env.HARDEN_KEY` 是标识符，不是字面量）。
 */
function resolverSource(name, cacheName) {
  return `
function ${name}() {
  if (${name}.${cacheName}) return ${name}.${cacheName};
  var raw = globalThis.env && globalThis.env.${ENV_KEY_VAR};
  if (!raw) throw new Error(String.fromCharCode(72,65,82,68,69,78,95,75,69,89,95,77,73,83,83,73,78,71));
  var t = String(raw).trim();
  var out = new Uint8Array(32);
  var i = 0;
  if (t.length === 64) {
    for (i = 0; i < 32; i++) out[i] = parseInt(t.slice(2 * i, 2 * i + 2), 16);
  } else {
    var bin = atob(t);
    for (i = 0; i < 32; i++) out[i] = bin.charCodeAt(i);
  }
  ${name}.${cacheName} = out;
  return out;
}`;
}

/**
 * 载荷格式 v2：`[keyId 1B][nonce 8B][密文]`。
 *
 * keyId = 2 → 主体密钥（env 模式下由 `globalThis.env.HARDEN_KEY` 提供）
 * keyId = 1 → 兜底密钥（内联在产物里，**只**保护"模块加载期就必须解开"的那批载荷）
 *
 * 为什么要有兜底密钥：js-confuser 的 stringConcealing 会在模块顶层把整张载荷表一次性解码
 * （实测 403 条），而 `globalThis.env` 要等第一个请求才挂上去。没有兜底就只能把这批串
 * 留成明文（那是 inline 之前那一版的做法，会漏出 `privateKey`/`warpIPv6` 这类词汇）。
 * 兜底密钥保护的东西本来就无法保密（谁拿到产物都能解），但它把"明文可见"变成"密文可见"，
 * 敏感词扫描与文本级聚类因此都失效。
 */
function buildCodecSource(keyBytes, initKeyBytes) {
  // 注意必须全局替换：`__KEY__` 现在出现在两处（KS 的默认参数、ENC 的主体密钥）。
  return RUNTIME.replace(/__KEY__/g, () => keyLiteral(keyBytes)).replace(
    /__INITKEY__/g,
    () => keyLiteral(initKeyBytes || keyBytes)
  );
}

/**
 * 随产物发布的运行时：只有解码器，没有编码器，没有注释。
 *
 * `names` 每次构建换掉两个函数名，产物因此不携带固定指纹；替换只在单词边界上进行。
 *
 * 重要：这段源码是在 js-confuser **跑完之后**追加到产物尾部的。
 * js-confuser 的 `stringConcealing` 会连**属性名**一起隐藏（`obj.prop` -> `obj[dec(i)]`），
 * 所以如果解码器活在 AST 里，它得先解码自己的密钥才能解码自己 —— 永远不会终止。
 * 把它放在 AST 之外还顺带保证了它不含任何字符串字面量。
 *
 * `options.keyMode`：
 *   'inline'（旧行为）—— 32 字节密钥以数组字面量内联在产物里，谁拿到产物谁能解。
 *   'env'（默认，见 scripts/obfuscate.mjs）—— 产物不含密钥，改由 resolver 在首次解码时
 *   从 `globalThis.env.HARDEN_KEY` 读；部署侧必须配置这个变量。
 */
export function buildDecoderSource(keyBytes, names = {}, options = {}) {
  const keyMode = options.keyMode === 'inline' ? 'inline' : 'env';
  const resolver = names.resolver || '__bpbRES';
  const resolverCache = names.resolverCache || '__bpbRESC';
  const initKey = options.initKey || keyBytes;
  let src;
  if (keyMode === 'env') {
    src = RUNTIME.replace(/__KEY__/g, () => `${resolver}()`)
      .replace(/__INITKEY__/g, () => keyLiteral(initKey))
      .replace(ENC_BLOCK, '')
      .trim();
    src = `${resolverSource(resolver, resolverCache).trim()}\n${src}`;
  } else {
    src = buildCodecSource(keyBytes, initKey).replace(ENC_BLOCK, '').trim();
  }
  if (names.ks && names.ks !== KS_NAME) {
    src = src.replace(new RegExp(`\\b${KS_NAME}\\b`, 'g'), names.ks);
  }
  if (names.dec && names.dec !== DEC_NAME) {
    src = src.replace(new RegExp(`\\b${DEC_NAME}\\b`, 'g'), names.dec);
  }
  return src;
}

/** 每次构建、每个产物独立的 helper 名（混淆时未绑定，混淆之后才声明）。 */
export function randomHelperName() {
  return '_0x' + randomBytes(4).toString('hex');
}

/**
 * 构建期 codec：`{ encode(str, keyId), decode(base64) }`。
 *
 * `encode(str)` 默认用主体密钥（keyId 2，env 模式下来自 `env.HARDEN_KEY`）；
 * `encode(str, 1)` 用兜底密钥，产出"加载期也能解"的载荷。
 */
export function makeCodec(keyBytes, initKeyBytes) {
  const factory = new Function(
    buildCodecSource(keyBytes, initKeyBytes) + `;return {e:${ENC_NAME},d:${DEC_NAME}};`
  );
  const { e, d } = factory();
  return {
    encode: (str, keyId) => e(str, keyId === 1 ? 1 : 2),
    decode: d,
  };
}

export function randomKey() {
  return new Uint8Array(randomBytes(32));
}

export function keyToBase64(keyBytes) {
  return Buffer.from(keyBytes).toString('base64');
}

// Node 侧仅用于 BPB 混淆脚本的“无 env 冷加载”探针。
// Cloudflare Workers 原生提供 scheduler；Node 没有，这里补一个无副作用的让出函数。
if (!globalThis.scheduler) {
  globalThis.scheduler = { yield: async () => {} };
}

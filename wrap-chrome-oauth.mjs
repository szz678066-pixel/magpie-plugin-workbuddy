// magpie-chrome-oauth-wrapper v1 — 通用包装器：把所有 oauth 登录的 url 改为自开独立 Chrome，不让宿主用 Edge/默认浏览器打开
// 用法：对插件导出的 1.x 工厂函数用 wrapPluginFactoryWithChrome(fn, { namespace }) 包一层即可（只包装 type==="oauth" 且非 cli/本地导入 的 methods）。
import { launchChromeWindow } from "./chrome-login.mjs";

function isLocalOrNonBrowser(url, label = "") {
  const u = String(url || "").toLowerCase();
  const lb = String(label || "").toLowerCase();
  // 读取本机登录态、本地回调提示页（非 http 开头）不需要再开网页
  if (!u.startsWith("http://") && !u.startsWith("https://")) return true;
  if (/读取本机|本机登录|本地客户端|local.*sign-?in|import.*local/i.test(label)) return true;
  // loopback 纯提示页（如 http://127.0.0.1:xxxx/start）若 url 本身就是给本机回调用的静态提示页：
  // 注意 Loomy/LobsterAI/Accio 的 loopback url 可能是真实授权页 redirect_uri；loopback 本身不是外网登录页，
  // 只有当 url 指向真实外网 OAuth 页面时我们才开 Chrome。这里判断：非 127.0.0.1/localhost 的外网 http(s) 一律自开 Chrome。
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/(start|local-notice|opened)(?:[/?#]|$)/i.test(u)) return true;
  return false;
}

export function wrapAuthWithChrome(auth, { namespace = "oauth" } = {}) {
  if (!auth || typeof auth !== "object" || !Array.isArray(auth.methods)) return auth;
  const wrappedMethods = auth.methods.map((m) => {
    if (!m || m.type !== "oauth" || typeof m.authorize !== "function") return m;
    return {
      ...m,
      async authorize(inputs, ctx = {}) {
        const r = await m.authorize(inputs, ctx);
        // already failed or already opened its own Chrome or code-only without url
        if (!r || r.type === "failed" || r.opened === true) return r;
        const rawUrl = typeof r.url === "string" ? r.url : "";
        if (isLocalOrNonBrowser(rawUrl, m.label)) {
          // url 若是本地回环真实回调服务首页或提示页，返回 url:"" + opened:true 防宿主 Edge 弹无意义提示页；
          // 但如果 url 是本地回环承载的真实跳转页（非 /start），保持原样
          if (rawUrl && /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(rawUrl) && !/127\.0\.0\.1|localhost/.test(m.label || "")) {
            // 本地回环授权 URL（例如 redirect 包装页）：同样用独立 Chrome 打开，避免 Edge 拿不到独立 profile 的登录态
          } else {
            return { ...r, url: rawUrl && /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(rawUrl) ? rawUrl : "", opened: true };
          }
        }
        // 开独立 Google Chrome（绝不交给宿主默认浏览器 Edge）
        let win = null;
        try {
          if (process.env.MAGPIE_DISABLE_CHROME_LAUNCH !== "1") {
            win = await launchChromeWindow({ startUrl: rawUrl, namespace });
          }
        } catch (e) {
          // 自开 Chrome 失败时：宁可诚实报错，也不把 url 交给宿主用 Edge 打开（Edge 没有目标 profile 登录态会串号）
          return { type: "failed", error: `独立 Google Chrome 启动失败（未使用默认浏览器/Edge）：${e?.message || e}` };
        }
        ctx?.signal?.addEventListener?.("abort", () => { win?.close?.().catch(() => {}); }, { once: true });
        const origCallback = r.callback;
        return {
          ...r,
          url: "",
          opened: true,
          instructions: `已为你打开独立的 Google Chrome 窗口（不使用默认浏览器/Edge）。${r.instructions || "请在窗口内完成登录授权。"}`,
          async callback(...args) {
            try {
              return await origCallback.apply(this, args);
            } finally {
              try { await win?.close?.(); } catch {}
            }
          },
        };
      },
    };
  });
  return { ...auth, methods: wrappedMethods };
}

export function wrapPluginFactoryWithChrome(factory, { namespace = "oauth" } = {}) {
  if (typeof factory !== "function" || factory.__chromeWrapped) return factory;
  const wrapped = async (input, options) => {
    const inst = await factory(input, options);
    if (inst && typeof inst === "object" && inst.auth) {
      return { ...inst, auth: wrapAuthWithChrome(inst.auth, { namespace }) };
    }
    return inst;
  };
  wrapped.__chromeWrapped = true;
  return wrapped;
}

// 包装整个模块的导出：对导出的函数工厂与含 .server 的对象包装，保留其余非插件导出（常量/内部工具/类）
export function wrapPluginModule(mod, { namespace = "oauth", providerIds = null } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(mod)) {
    // skip pure constants and default OpenCode2 object descriptors
    if (k === "default" && v && typeof v === "object" && ("server" in v || "id" in v || "tui" in v)) {
      // OpenCode2 object default: host.js checks default.server; keep untouched unless needed
      out[k] = v;
      continue;
    }
    if (typeof v === "function") {
      // only wrap async plugin factories (they return a promise of object with auth/provider)
      // wrapping pure helper functions is harmless because wrapPluginFactoryWithChrome only touches result if result.auth exists
      out[k] = wrapPluginFactoryWithChrome(v, { namespace });
    } else if (v && typeof v === "object" && typeof v.server === "function") {
      out[k] = { ...v, server: wrapPluginFactoryWithChrome(v.server, { namespace }) };
    } else {
      out[k] = v;
    }
  }
  return out;
}

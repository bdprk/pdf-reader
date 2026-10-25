/* 构建代理补丁：让 Node 的出站请求走本地代理，但本机地址（127.0.0.1 / localhost）直连。
   用法：node desktop/build.cjs（内部会自动注入）
   仅用于当前网络环境下的构建，不属于应用运行时代码。*/

const proxy =
  process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);

function isLocal(host) {
  if (!host) return false;
  const h = String(host).replace(/^\[|\]$/g, "").toLowerCase();
  return LOCAL_HOSTS.has(h) || h === "127.0.0.1" || h.endsWith(".localhost");
}

function hostOf(urlLike) {
  try {
    return new URL(urlLike).hostname;
  } catch {
    return null;
  }
}

if (!proxy) {
  console.warn("[proxy-patch] 未检测到代理环境变量，跳过");
} else {
  /* ---- 1. undici / global fetch：按目标主机选择 dispatcher ---- */
  try {
    const undici = require("undici");
    const { setGlobalDispatcher, ProxyAgent, Agent } = undici;
    const proxyAgent = new ProxyAgent(proxy);
    const directAgent = new Agent();
    setGlobalDispatcher(proxyAgent);

    const origFetch = globalThis.fetch;
    if (typeof origFetch === "function") {
      globalThis.fetch = function (input, init = {}) {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input && typeof input.url === "string"
                ? input.url
                : null;
        if (url && isLocal(hostOf(url))) {
          return origFetch.call(globalThis, input, { ...init, dispatcher: directAgent });
        }
        return origFetch.call(globalThis, input, init);
      };
      console.log("[proxy-patch] fetch → " + proxy + "（本机地址直连）");
    } else {
      console.log("[proxy-patch] undici dispatcher → " + proxy);
    }
  } catch (e) {
    console.warn("[proxy-patch] undici 补丁失败:", e.message);
  }

  /* ---- 2. http/https.request：本机地址不挂代理 agent ---- */
  try {
    const { HttpsProxyAgent } = require("https-proxy-agent");
    const http = require("node:http");
    const https = require("node:https");
    const agent = new HttpsProxyAgent(proxy);

    const isPlainOptions = (a) =>
      a && typeof a === "object" && !(a instanceof URL) && typeof a.href === "undefined";

    const patch = (mod, name) => {
      const orig = mod[name];
      mod[name] = function (...args) {
        // 判断目标主机：可能是 URL 字符串、URL 对象，或 options 中的 host/hostname
        let host = null;
        for (const a of args) {
          if (typeof a === "string" || a instanceof URL) {
            host = hostOf(typeof a === "string" ? a : a.href);
            if (host) break;
          } else if (isPlainOptions(a)) {
            host = a.host || a.hostname || null;
            if (host) break;
          }
        }
        if (isLocal(host)) return orig.apply(mod, args);

        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if (isPlainOptions(a) && !a.agent) {
            args[i] = { ...a, agent };
            break;
          }
        }
        return orig.apply(mod, args);
      };
    };
    patch(https, "request");
    patch(http, "request");
    console.log("[proxy-patch] http(s).request → " + proxy + "（本机地址直连）");
  } catch (e) {
    console.warn("[proxy-patch] http 补丁失败:", e.message);
  }
}

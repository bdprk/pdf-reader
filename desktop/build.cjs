/* 构建包装器：先注入代理补丁与二进制镜像，再调用 electron-builder 编程 API
   用法：node desktop/build.cjs [portable|nsis|all]  默认 all */

const targetsArg = process.argv[2] || "all";
const targetMap = { portable: ["portable"], nsis: ["nsis"], all: ["portable", "nsis"] };
const targets = targetMap[targetsArg] || targetMap.all;

// electron-builder 工具二进制：走本地镜像（副本已预置于 .builder-bin 与构建缓存）
const binServer = require("./bin-server.cjs");
process.env.ELECTRON_BUILDER_BINARIES_MIRROR = binServer.url + "/";
process.env.ELECTRON_BUILDER_BINARIES_ALLOW_HTTP = "true";

require("./proxy-patch.cjs");

const builder = require("electron-builder");

console.log("[build] 目标:", targets.join(", "));

builder
  .build({
    targets: builder.Platform.WINDOWS.createTarget(targets),
    config: undefined, // 使用 package.json 中的 build 配置
  })
  .then((result) => {
    console.log("[build] 完成:", JSON.stringify(result));
    binServer.server.close();
    process.exit(0);
  })
  .catch((e) => {
    console.error("[build] 失败:", e && e.stack ? e.stack : e);
    binServer.server.close();
    process.exit(1);
  });

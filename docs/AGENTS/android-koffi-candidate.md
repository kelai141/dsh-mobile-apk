# test2 / DSH 0.3.0-rc.1：Koffi 候选检查

七个上游包仍声明精确依赖 `koffi@3.1.1`，它的 npm 包未提供 Android 预编译绑定。这里沿用源码构建链的 **3.2.1 整包替代**，不改上游声明。不要把旧快照中的 3.1.4/3.1.5 二进制和新版 JS 混装。该检查只读取待验候选。默认 RC2 快照同样按 ABI 选取原生绑定，应用最低版本为 Android 9（API 28）。

## 装配后（构建机）

在仓库根目录用已装配的 `usr` 和 npm 归档缓存执行。两个 ABI 分别运行，x86_64 对应 npm 的 x64。

```sh
node scripts/source-build/check-koffi-candidate.cjs --usr "$STAGED_USR" --abi x86_64 --api 28 --cache "$OVERLAY_CACHE"
node --test scripts/source-build/check-koffi-candidate.test.mjs
```

`android-koffi-candidate.json` 记录 npm 官方 `koffi`、`@koromix/koffi-android-{arm64,x64}` 3.2.1 的 dist.integrity（SHA-512）和解出的加载文件及原生绑定 SHA-256。检查签名基座锁中的 Node 文件、七个依赖方的声明与实际解析路径，拒绝私有旧副本或其他平台绑定。带缓存时需看到 `archiveChecked: true`。构建机不加载 Android 代码，`native: "not run"` 不能当作设备通过。

两个绑定用 `readelf -W --dyn-syms <koffi.node>` 都可见强引用 `getentropy@LIBC_P`，因此仅允许 API 28 及以上。API 26/27 支持仍需独立重编、核对依赖符号并实测，不能靠修改声明获得。更换绑定后须重新核对归档、ELF 架构、Android API 和 Node 导出，不能照抄新摘要。

## 原生加载（设备）

在隔离测试包内，随脚本提供同目录的 `android-node-candidate.json` 和 `android-koffi-candidate.json`，从应用正常启动的进程用同一套 Node 执行，填入实际 ABI、系统 API 和已安装的 usr：

```sh
"$USR/bin/node" "$CHECK_DIR/check-koffi-candidate.cjs" --usr "$USR" --abi "$ABI" --api "$API" --native
```

检查应用 UID、设备 API、Node 版本/ABI、实际载入的绑定及通过 Koffi 调用 libc 的 getpid 返回值。保留应用启动来源与 `native: "pass"` 两份证据，UID 数字本身不能区分 run-as 和应用启动。还需从实际界面验证旧会话读取、写入、重启后重读和终端子进程。此检查不证明这些业务路径已经通过。

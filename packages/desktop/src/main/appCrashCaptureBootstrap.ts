import { logger } from "./logger.js";
import { initializeCrashCapture, type CrashCapturePaths } from "./desktopCrashCapture.js";

// 须在 appARMSBootstrap 之前完成：先由 desktopEarlyDataBaseDirBootstrap 注入 dataBaseDir，再配置 crashDumps。
// remoteCrashReporterEnabled=true 表示 ARMS 已接管远端 crash 上报，不再启动仅本地的 crashReporter。
// 本 fork 的策略：崩溃上报无条件关闭，ARMS 以 enable=false 初始化、不会安装它的 crash collector，
// 也就不会有人调用 crashReporter.start。因此这里固定传 false，启动仅本地的 crashReporter
// （uploadToServer=false）：dump 继续落到 crashDumps 并被归档到本地 archive 供排查，但绝不上传。
export const crashCapturePaths: CrashCapturePaths = initializeCrashCapture(logger, false);

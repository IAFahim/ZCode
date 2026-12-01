// 自动压缩阈值的 −/+ 步进（chat 输入区 context 面板，contextUsage.tsx）。
// 固定档位之外任意 5% 粒度的值都要可达（例如 25%）；纯计算集中在这里便于单测，组件只负责渲染与写回设置。

/** 步长（百分点）。 */
export const AUTO_COMPACT_THRESHOLD_STEP_PERCENT = 5;
/** 设置值下限，与 validationAppSettings / zcode-protocol 的 autoCompactThresholdPercent 下限一致。 */
export const MIN_AUTO_COMPACT_THRESHOLD_PERCENT = 5;
/** Auto = 统一算法（尽量晚压缩），对应设置值 100。 */
export const AUTO_COMPACT_THRESHOLD_AUTO_PERCENT = 100;
/** 从 Auto 往回走先落到最大的固定档位 90，而不是 95：与下方档位行的首个非 Auto 档保持一致。 */
const AUTO_COMPACT_STEP_DOWN_TARGET_PERCENT = 90;
/**
 * 窗口大小未知时只允许对任何窗口都安全的取值；下限与 contextUsage.tsx 的
 * AUTO_COMPACT_SAFE_OPTIONS 最小档位（50）一致。
 */
export const MIN_AUTO_COMPACT_SAFE_THRESHOLD_PERCENT = 50;
/**
 * 低于该 token 数的触发点不提供：压缩后的基线（系统提示 + 工具定义 + 摘要）通常已有几万 token，
 * 阈值低于基线会在每个模型步反复触发压缩（上游有 rapid-refill 熔断，但白白浪费一次压缩）。
 */
export const MIN_AUTO_COMPACT_THRESHOLD_TOKENS = 64_000;

export interface AutoCompactThresholdSteps {
  /** 归一化后的当前值；100 = Auto。 */
  value: number;
  /** 当前窗口允许的最低阈值。 */
  min: number;
  /** 「−」（更早压缩）的目标值；已到下限时为 null，按钮应禁用。 */
  stepDown: number | null;
  /** 「+」（更晚压缩）的目标值；已是 Auto 时为 null，按钮应禁用。 */
  stepUp: number | null;
}

function isKnownWindowTokens(windowTokens: number | null | undefined): windowTokens is number {
  return typeof windowTokens === "number" && Number.isFinite(windowTokens) && windowTokens > 0;
}

/** 当前窗口下允许的最低阈值；窗口未知时取安全下限。 */
export function resolveMinAutoCompactThresholdPercent(
  windowTokens: number | null | undefined,
): number {
  if (!isKnownWindowTokens(windowTokens)) {
    return MIN_AUTO_COMPACT_SAFE_THRESHOLD_PERCENT;
  }
  // 先乘后除：64000 / 640000 * 100 在浮点下是 10.000000000000002，直接 ceil 会把 10% 档误判成 11。
  const tokensFloor = Math.ceil((MIN_AUTO_COMPACT_THRESHOLD_TOKENS * 100) / windowTokens);
  // 窗口本身装不下基线 token 数时（下限 ≥ 100）没有任何可用档位，只剩 Auto。
  return Math.min(
    AUTO_COMPACT_THRESHOLD_AUTO_PERCENT,
    Math.max(MIN_AUTO_COMPACT_THRESHOLD_PERCENT, tokensFloor),
  );
}

/** 设置缺省或手改出的非法值一律按 Auto 展示，不让步进器卡在一个写不回去的值上。 */
export function normalizeAutoCompactThresholdPercent(value: number | null | undefined): number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_AUTO_COMPACT_THRESHOLD_PERCENT &&
    value <= AUTO_COMPACT_THRESHOLD_AUTO_PERCENT
    ? value
    : AUTO_COMPACT_THRESHOLD_AUTO_PERCENT;
}

/**
 * 由当前值与窗口大小推出步进器的展示值和两个按钮的目标值。
 * 低于当前窗口下限的已选值（换了大窗口模型后留下的 25%）原样展示，只是不能再往更早走。
 */
export function resolveAutoCompactThresholdSteps(
  current: number | null | undefined,
  windowTokens: number | null | undefined,
): AutoCompactThresholdSteps {
  const value = normalizeAutoCompactThresholdPercent(current);
  const min = resolveMinAutoCompactThresholdPercent(windowTokens);
  return {
    value,
    min,
    stepDown:
      value <= min
        ? null
        : Math.max(
            min,
            value === AUTO_COMPACT_THRESHOLD_AUTO_PERCENT
              ? AUTO_COMPACT_STEP_DOWN_TARGET_PERCENT
              : value - AUTO_COMPACT_THRESHOLD_STEP_PERCENT,
          ),
    stepUp:
      value >= AUTO_COMPACT_THRESHOLD_AUTO_PERCENT
        ? null
        : Math.min(
            AUTO_COMPACT_THRESHOLD_AUTO_PERCENT,
            Math.max(min, value + AUTO_COMPACT_THRESHOLD_STEP_PERCENT),
          ),
  };
}

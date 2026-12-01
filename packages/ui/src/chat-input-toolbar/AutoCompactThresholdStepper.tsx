import { MinusIcon, PlusIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import {
  AUTO_COMPACT_THRESHOLD_AUTO_PERCENT,
  type AutoCompactThresholdSteps,
} from "@/chat-input-toolbar/autoCompactThresholdSteps.js";
import type { useZCodeIntl } from "@/i18n/IntlProvider.js";

const STEP_BUTTON_CLASS =
  "inline-flex size-5 items-center justify-center rounded-md text-foreground-subtle transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40";

/**
 * 自动压缩阈值的 −/+ 步进器：挂在 context 面板「上下文达到时压缩」标签右侧，
 * 让固定档位之外的值（如 25%）也能到达。纯展示，目标值由父组件写回设置。
 */
export function AutoCompactThresholdStepper({
  intl,
  onStep,
  steps,
}: {
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  onStep: (percent: number) => void;
  steps: AutoCompactThresholdSteps;
}) {
  const stepDownLabel = intl.formatMessage({ id: "chat.contextUsage.autoCompactStepDown" });
  const stepUpLabel = intl.formatMessage({ id: "chat.contextUsage.autoCompactStepUp" });
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <button
        aria-label={stepDownLabel}
        className={STEP_BUTTON_CLASS}
        disabled={steps.stepDown === null}
        onClick={() => {
          if (steps.stepDown !== null) onStep(steps.stepDown);
        }}
        title={stepDownLabel}
        type="button"
      >
        <MinusIcon aria-hidden="true" className="size-3.5" />
      </button>
      {/* 焦点留在按钮上，数值变化需要主动播报，读屏用户才知道当前档位。
          min-w-9 容得下「Auto」与「99%」里较宽的一个，切换时不让左侧标签左右跳动。 */}
      <span
        aria-live="polite"
        className={cn(
          "min-w-9 text-center font-mono text-ui-xs tabular-nums",
          steps.value === AUTO_COMPACT_THRESHOLD_AUTO_PERCENT
            ? "text-foreground-subtle"
            : "text-foreground",
        )}
      >
        {steps.value === AUTO_COMPACT_THRESHOLD_AUTO_PERCENT
          ? intl.formatMessage({ id: "chat.contextUsage.autoCompactAtAuto" })
          : `${steps.value}%`}
      </span>
      <button
        aria-label={stepUpLabel}
        className={STEP_BUTTON_CLASS}
        disabled={steps.stepUp === null}
        onClick={() => {
          if (steps.stepUp !== null) onStep(steps.stepUp);
        }}
        title={stepUpLabel}
        type="button"
      >
        <PlusIcon aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}

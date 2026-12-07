import { Slider as BaseSlider } from "@base-ui/react/slider";

export interface SliderProps {
  id?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  onValueChange: (value: number) => void;
}

/** Accessible single-value slider backed by @base-ui/react/slider. */
export function Slider({
  id,
  value,
  min = 0,
  max = 100,
  step = 1,
  disabled = false,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  onValueChange,
}: SliderProps) {
  return (
    <BaseSlider.Root
      id={id}
      value={value}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onValueChange={(next) => {
        const resolved = Array.isArray(next) ? next[0] : next;
        if (typeof resolved === "number" && Number.isFinite(resolved)) {
          onValueChange(resolved);
        }
      }}
      data-buzz-ui=""
      className="buzz-slider"
    >
      <BaseSlider.Control className="buzz-slider-control">
        <BaseSlider.Track className="buzz-slider-track">
          <BaseSlider.Indicator className="buzz-slider-indicator" />
          <BaseSlider.Thumb
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            className="buzz-slider-thumb"
          />
        </BaseSlider.Track>
      </BaseSlider.Control>
    </BaseSlider.Root>
  );
}

import { useEffect, useMemo, useRef } from "react";
import { AreaSeries, ColorType, LastPriceAnimationMode, LineSeries, LineStyle, TickMarkType, createChart, createSeriesMarkers,
  type AutoscaleInfo, type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi, type SeriesMarker, type Time } from "lightweight-charts";
import { tradingViewData } from "../lib/tradingview-data";
import { formatDateTime } from "../lib/format";
import { intlLocale, perLocale, t, useLocale } from "../i18n";
const shortTime = perLocale(() => new Intl.DateTimeFormat(intlLocale, { hour: "numeric", minute: "2-digit" }));
const shortDate = perLocale(() => new Intl.DateTimeFormat(intlLocale, { month: "short", day: "numeric" }));

/** Convert existing OKLCH theme tokens to sRGB accepted by the Canvas chart library. */
function themeColor(element: HTMLElement, token: string, fallback: string): string {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!context) return fallback;
  context.fillStyle = getComputedStyle(element).getPropertyValue(token).trim() || fallback;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}

/**
 * TradingView owns all drag gestures and rendering; React updates data without resetting historical position.
 * The area is each bucket's average. With showPeak a dashed line traces the bucket's worst sample, so short
 * spikes the average hides stay visible. threshold draws the alert line, keeps it inside the y-axis, and
 * marks every bucket whose worst sample reached it. The last point is the live, still-filling bucket.
 */
export function TradingViewMetricChart({ title, points, formatter, showPeak = false, threshold = null }: {
  title: string; points: { at: number; value: number | null | undefined; peak?: number | null }[];
  formatter: (value: number | null | undefined) => string;
  showPeak?: boolean;
  threshold?: number | null;
}) {
  const language = useLocale();
  const container = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Area"> | null>(null);
  const priorLast = useRef<Time | null>(null);
  const rangeText = useRef<HTMLDivElement>(null);
  const hoverText = useRef<HTMLDivElement>(null);
  const data = useMemo(() => tradingViewData(points), [points]);
  const peaks = useMemo(() => showPeak ? tradingViewData(points.map(point => ({ at: point.at, value: point.peak })))
    : [], [points, showPeak]);
  const peakSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const thresholdRef = useRef(threshold);
  thresholdRef.current = threshold;
  const peaksRef = useRef(peaks);
  peaksRef.current = peaks;
  const warningRef = useRef("rgb(180, 83, 9)");
  const thresholdLine = useRef<IPriceLine | null>(null);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  /** Repaints the alert line and breach markers from the current threshold, data, and theme colour. */
  const paintAlerts = useRef(() => {});
  const dragging = useRef(false);
  const pending = useRef<(() => void) | null>(null);
  useEffect(() => {
    const element = container.current!;
    const chart = createChart(element, {
      autoSize: true,
      layout: { attributionLogo: true, background: { type: ColorType.Solid, color: "transparent" }, fontSize: 11 },
      handleScale: false,
      handleScroll: { pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false, mouseWheel: false },
      kineticScroll: { mouse: false, touch: false },
      rightPriceScale: { visible: false }, leftPriceScale: { visible: true, borderVisible: false, entireTextOnly: true },
      timeScale: { timeVisible: true, secondsVisible: false, fixLeftEdge: true, fixRightEdge: true,
        lockVisibleTimeRangeOnResize: true, borderVisible: false, shiftVisibleRangeOnNewBar: false,
        tickMarkMaxCharacterLength: 9,
        tickMarkFormatter: (time: Time, kind: TickMarkType) => typeof time === "number"
          ? (kind <= TickMarkType.DayOfMonth ? shortDate : shortTime)().format(time * 1000) : "" },
      localization: { timeFormatter: (time: Time) => typeof time === "number" ? formatDateTime(time * 1000) : "", priceFormatter: (value: number) => formatter(value) },
      grid: { vertLines: { visible: false } }
    });
    const priceFormat = { type: "custom" as const, formatter: (value: number) => formatter(value), minMove: 0.01 };
    const series = chart.addSeries(AreaSeries, { priceScaleId: "left", lineWidth: 2, priceLineVisible: false,
      lastValueVisible: false, crosshairMarkerVisible: true, priceFormat,
      autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
        const range = original(); const limit = thresholdRef.current;
        return !range?.priceRange || limit == null ? range : { ...range, priceRange: {
          minValue: Math.min(range.priceRange.minValue, limit), maxValue: Math.max(range.priceRange.maxValue, limit) } };
      } });
    const peakSeries = showPeak ? chart.addSeries(LineSeries, { priceScaleId: "left", lineWidth: 1, lineStyle: LineStyle.Dashed,
      priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, priceFormat }) : null;
    chartRef.current = chart; seriesRef.current = series; peakSeriesRef.current = peakSeries;
    paintAlerts.current = () => {
      const limit = thresholdRef.current;
      if (limit == null) {
        if (thresholdLine.current) { series.removePriceLine(thresholdLine.current); thresholdLine.current = null; }
        markers.current?.setMarkers([]);
        return;
      }
      const lineOptions = { price: limit, color: warningRef.current, lineWidth: 1 as const, lineStyle: LineStyle.Dashed,
        axisLabelVisible: true, title: t("Alert") };
      if (thresholdLine.current) thresholdLine.current.applyOptions(lineOptions);
      else thresholdLine.current = series.createPriceLine(lineOptions);
      const worst = new Map(peaksRef.current.map(point => [point.time, "value" in point ? point.value : undefined]));
      const breaches: SeriesMarker<Time>[] = [];
      for (const point of series.data()) {
        if (!("value" in point)) continue;
        const peak = Math.max(point.value, worst.get(point.time) ?? -Infinity);
        if (peak >= limit) breaches.push({ time: point.time, position: "atPriceMiddle", price: peak, shape: "circle",
          color: warningRef.current, size: 0.6 });
      }
      if (!markers.current) markers.current = createSeriesMarkers(series, breaches);
      else markers.current.setMarkers(breaches);
    };
    const reducedMotion = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    const updatePulse = () => series.applyOptions({ lastPriceAnimation: reducedMotion?.matches
      ? LastPriceAnimationMode.Disabled : LastPriceAnimationMode.Continuous });
    updatePulse();
    reducedMotion?.addEventListener("change", updatePulse);
    const theme = () => {
      const ink = themeColor(element, "--color-muted", "#a0aab8");
      const line = themeColor(element, "--chart-series", "#2463eb");
      chart.applyOptions({ layout: { textColor: ink }, grid: { horzLines: { color: themeColor(element, "--color-rule", "#293340") } } });
      series.applyOptions({ lineColor: line, topColor: line.replace("rgb(", "rgba(").replace(")", ", 0.22)"), bottomColor: line.replace("rgb(", "rgba(").replace(")", ", 0.08)") });
      peakSeries?.applyOptions({ color: line });
      if (thresholdRef.current != null) { warningRef.current = themeColor(element, "--color-warning", "#b45309"); paintAlerts.current(); }
    };
    theme();
    const observer = new MutationObserver(theme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    chart.timeScale().subscribeVisibleTimeRangeChange(range => {
      if (rangeText.current) rangeText.current.textContent = range && typeof range.from === "number" && typeof range.to === "number"
        ? `${formatDateTime(range.from * 1000)} – ${formatDateTime(range.to * 1000)}` : "";
    });
    chart.subscribeCrosshairMove(event => {
      const item = event.seriesData.get(series);
      const tooltip = hoverText.current;
      if (!tooltip) return;
      if (!event.point || !event.time || typeof event.time !== "number" || !item || !("value" in item)
        || event.point.x < 0 || event.point.y < 0 || event.point.x > element.clientWidth || event.point.y > element.clientHeight) {
        tooltip.style.display = "none";
        return;
      }
      const peakItem = peakSeries ? event.seriesData.get(peakSeries) : undefined;
      const peak = peakItem && "value" in peakItem ? peakItem.value as number : null;
      const limit = thresholdRef.current;
      const live = event.time === series.data().at(-1)?.time;
      tooltip.textContent = [
        `${formatDateTime(event.time * 1000)}${live ? ` · ${t("Live")}` : ""}`,
        peakSeries ? `${t("Average")}: ${formatter(item.value)}` : `${title}: ${formatter(item.value)}`,
        peak != null ? `${t("Peak")}: ${formatter(peak)}` : null,
        limit != null && Math.max(item.value, peak ?? -Infinity) >= limit ? t("Reached the {0} alert threshold.", formatter(limit)) : null,
        live ? t("Still updating with each heartbeat.") : null
      ].filter(Boolean).join("\n");
      tooltip.style.display = "block";
      // Pinned to the top and kept beside the crosshair, never over it, so the hovered point stays visible.
      // event.point.x is measured from the plot, which starts after the left price axis.
      const x = event.point.x + chart.priceScale("left").width();
      const gap = 16, width = tooltip.offsetWidth;
      const right = x + gap;
      const left = right + width <= element.clientWidth - 8 ? right : x - gap - width;
      tooltip.style.left = `${Math.max(8, left)}px`;
      tooltip.style.top = "8px";
    });
    const begin = () => { dragging.current = true; };
    const end = () => { dragging.current = false; pending.current?.(); pending.current = null; };
    element.addEventListener("pointerdown", begin);
    window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end);
    return () => {
      reducedMotion?.removeEventListener("change", updatePulse);
      observer.disconnect(); element.removeEventListener("pointerdown", begin);
      window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end);
      pending.current = null; chart.remove(); chartRef.current = null; seriesRef.current = null; priorLast.current = null;
      peakSeriesRef.current = null; thresholdLine.current = null; markers.current = null; paintAlerts.current = () => {};
    };
  }, [formatter, title, language, showPeak]);
  useEffect(() => {
    const element = container.current;
    if (threshold != null && element) warningRef.current = themeColor(element, "--color-warning", "#b45309");
    paintAlerts.current();
  }, [threshold]);
  useEffect(() => {
    const apply = () => {
      const chart = chartRef.current, series = seriesRef.current;
      if (!chart || !series) return;
      const range = chart.timeScale().getVisibleRange();
      const logical = chart.timeScale().getVisibleLogicalRange();
      const following = !range || priorLast.current === null || range.to >= priorLast.current;
      series.setData(data);
      peakSeriesRef.current?.setData(peaks);
      paintAlerts.current();
      if (data.length) {
        if (following) {
          const slots = logical ? Math.max(2, logical.to - logical.from) : 59;
          chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, data.length - 1 - slots), to: data.length - 1 });
        } else if (range) chart.timeScale().setVisibleRange(range);
      }
      priorLast.current = data.at(-1)?.time ?? null;
    };
    if (dragging.current) pending.current = apply; else apply();
  }, [data, peaks, language]);
  return <div className="tradingview-metric" role="group" aria-label={t("{0} Draggable History", title)}>
    <div ref={container} className="tradingview-canvas" tabIndex={0} aria-label={t("{0} Chart", title)}
      aria-description={t("Drag horizontally to browse history. Arrow keys pan; End returns to latest. Zoom is disabled.")}
      onKeyDown={event => {
        const scale = chartRef.current?.timeScale(); const range = scale?.getVisibleLogicalRange();
        if (!scale || !range) return;
        if (event.key === "End") { event.preventDefault(); scale.scrollToRealTime(); }
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault(); const move = (range.to - range.from) / 2 * (event.key === "ArrowLeft" ? -1 : 1);
          scale.setVisibleLogicalRange({ from: range.from + move, to: range.to + move });
        }
      }} />
    <div ref={hoverText} className="tradingview-tooltip" role="tooltip" />
    {showPeak || threshold != null ? <ul className="tradingview-legend" aria-label={t("Chart Legend")}>
      <li><span className="tradingview-legend__swatch tradingview-legend__swatch--average" aria-hidden="true" />{t("Average")}</li>
      {showPeak ? <li><span className="tradingview-legend__swatch tradingview-legend__swatch--peak" aria-hidden="true" />{t("Peak")}</li> : null}
      {threshold != null ? <li><span className="tradingview-legend__swatch tradingview-legend__swatch--alert" aria-hidden="true" />{t("Alert {0}", formatter(threshold))}</li> : null}
    </ul> : null}
    <div className="tradingview-caption" ref={rangeText} />
  </div>;
}

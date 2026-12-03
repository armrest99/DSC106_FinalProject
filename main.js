"use strict";

const fires = [
  { name: "Palisades", color: "#14669f", location: [-118.55, 34.07] },
  { name: "Eaton", color: "#af401c", location: [-118.10, 34.19], dash: "6 4" },
];
const confidenceLevels = new Set(["good", "saturated", "cloudy", "high_prob", "med_prob"]);
const fiveMinutes = 5 * 60_000;
const hour = 60 * 60_000;
const pstOffset = 8 * hour;
const scanEnergyTJ = 0.3;

const localTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const localDay = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", month: "short", day: "numeric",
});
const localClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit",
});
const formatTime = time => localTime.format(time).replace(/ at |, /, " · ");
const clock = time => localClock.format(time).replace(":00", "");
const number = d3.format(",.2~f");
const oneDecimal = d3.format(",.1f");
const whole = d3.format(",.0f");
const possessive = name => name.endsWith("s") ? name + "’" : name + "’s";

function showError(id, message, error) {
  d3.select(id).property("hidden", false).text(message);
  console.error(error);
}

function parseFire(row) {
  if (!fires.some(fire => fire.name === row.fire) || !confidenceLevels.has(row.confidence)) return null;
  const time = Date.parse(row.time_utc);
  if (!Number.isFinite(time)) return null;
  const slot = Math.floor((time - 60_000) / fiveMinutes) * fiveMinutes + 60_000;
  const power = row.frp_mw.trim() === "" ? undefined : +row.frp_mw;
  return { time: slot, fire: row.fire, power: Number.isFinite(power) && power >= 0 ? power : undefined };
}

async function loadFireData() {
  const detections = await d3.csv("./data/fires.csv", parseFire);
  const [first, last] = d3.extent(detections, row => row.time);
  if (first === undefined) throw new Error("The fire CSV contains no usable detections.");
  const totals = d3.rollup(detections.filter(row => row.power !== undefined),
    rows => d3.sum(rows, row => row.power) / 1000, row => row.time, row => row.fire);

  const scans = d3.range(first, last + fiveMinutes, fiveMinutes).map(time => ({
    time,
    power: fires.map(fire => totals.get(time)?.get(fire.name)),
  }));
  const running = fires.map(() => undefined);
  scans.forEach(scan => {
    scan.energy = scan.power.map((power, i) => {
      if (power !== undefined) running[i] = (running[i] ?? 0) + power * scanEnergyTJ;
      return running[i];
    });
  });
  const hourly = Array.from(d3.group(scans, scan => +d3.utcHour.floor(scan.time)), ([time, rows]) => ({
    time,
    power: fires.map((_, i) => d3.mean(rows, row => row.power[i])),
    energy: rows.at(-1).energy,
  }));

  const stats = fires.map((fire, i) => {
    const measured = scans.filter(scan => scan.power[i] !== undefined);
    const peakHour = hourly[d3.maxIndex(hourly, row => row.power[i])];
    const peakScan = scans[d3.maxIndex(scans, row => row.power[i])];
    const total = scans.at(-1).energy[i];
    return {
      first: measured[0].time,
      peakHour: { time: peakHour.time, value: peakHour.power[i] },
      peakScan: { time: peakScan.time, value: peakScan.power[i] },
      total,
      half: scans.find(scan => scan.energy[i] >= total / 2).time,
    };
  });
  const earlyEnd = Date.parse("2025-01-09T00:00:00-08:00");
  const gap = longestGap(scans, 0, stats[0].first, earlyEnd);
  return { scans, hourly, stats, earlyEnd, gap };
}

function longestGap(scans, index, start, end) {
  let best = null;
  let runStart = null;
  for (const scan of scans) {
    if (scan.time < start || scan.time >= end) continue;
    if (scan.power[index] === undefined) {
      runStart ??= scan.time;
    } else if (runStart !== null) {
      if (!best || scan.time - runStart > best.end - best.start) best = { start: runStart, end: scan.time };
      runStart = null;
    }
  }
  return best;
}

function rowIndexAt(rows, time) {
  return Math.max(0, d3.bisector(row => row.time).right(rows, time) - 1);
}

function valueAt(rows, time, measure, index) {
  return rows[rowIndexAt(rows, time)]?.[measure][index];
}

function startFire(data) {
  const { scans, hourly, stats, earlyEnd, gap } = data;
  const [P, E] = stats;
  const measureSelect = d3.select("#fire-measure");
  const range = d3.select("#fire-period");
  const resolution = d3.select("#fire-resolution");
  const slider = d3.select("#fire-slider");
  const timeLabel = d3.select("#fire-time");
  const storyNote = d3.select("#story-note");
  const values = d3.select("#fire-values").selectAll("li").data(fires).join("li");
  values.append("span").attr("class", "series-line").attr("aria-hidden", "true")
    .style("color", fire => fire.color).classed("dashed", fire => !!fire.dash);
  values.append("span").text(fire => fire.name);
  const valueLabels = values.append("strong");
  const stage = d3.select("#timeline-stage").node();
  const chart = d3.select("#timeline");
  const nearest = d3.bisector(row => row.time).center;
  let rows, active, x, y, cursor, highlights, focus = null;

  const measure = () => measureSelect.property("value");
  const unit = () => measure() === "power" ? "GW" : "TJ";
  const hoursBetween = (a, b) => Math.round((b - a) / hour);

  const steps = [
    {
      view: { measure: "power", range: "early", resolution: "hourly" }, time: P.first, focus: "detect-0",
      text: `At ${clock(P.first)} on January 7, GOES-18 picks up the first heat from the Palisades Fire in the hills above Pacific Palisades. Pushed by Santa Ana winds, it is giving off ${whole(valueAt(hourly, Date.parse("2025-01-07T16:00:00-08:00"), "power", 0))} GW by 4 PM.`,
    },
    {
      view: { measure: "power", range: "early", resolution: "hourly" }, time: E.first, focus: "detect-1",
      text: `At ${clock(E.first)}, ${hoursBetween(P.first, E.first)} hours later and 27 miles to the east, a second fire appears in the foothills above Altadena: the Eaton Fire. Los Angeles is now fighting two major fires at once.`,
    },
    {
      view: { measure: "power", range: "early", resolution: "hourly" }, time: P.peakHour.time, focus: "peak-0",
      text: `Around ${clock(P.peakHour.time)}, Palisades peaks at ${oneDecimal(P.peakHour.value)} GW (hourly mean), roughly the output of ${whole(P.peakHour.value)} large power plants. Eaton peaks at ${clock(E.peakHour.time).replace("12 AM", "midnight")} at ${oneDecimal(E.peakHour.value)} GW. Both fires burn hardest in the dark, while the winds are strongest.`,
    },
    {
      view: { measure: "energy", range: "early", resolution: "hourly" }, time: P.half, focus: "half-0",
      text: `Now switch from power to total energy. By ${clock(P.half)} on January 8, ${hoursBetween(P.first, P.half)} hours after it appeared, Palisades had released half of all the energy the satellite would measure from it over five days. Eaton reached that halfway mark ${hoursBetween(E.first, E.half)} hours after it appeared.`,
    },
    {
      view: { measure: "power", range: "all", resolution: "scan" }, time: E.peakScan.time, focus: "peak-1",
      text: `Over the next four days both fires fade, but unevenly. Individual 5-minute scans jump around, and hourly averages hide the spikes. Eaton’s highest single scan, ${oneDecimal(E.peakScan.value)} GW, is ${whole(100 * (E.peakScan.value / E.peakHour.value - 1))}% above its highest hourly mean. Eaton’s record also breaks into long gaps. The fire was not out, but it was too small or too hidden for the satellite to measure.`,
    },
  ];
  const stepButtons = d3.selectAll(".step");

  function setStep(index) {
    const step = steps[index];
    measureSelect.property("value", step.view.measure);
    range.property("value", step.view.range);
    resolution.property("value", step.view.resolution);
    focus = step.focus;
    stepButtons.attr("aria-pressed", (_, i) => String(i === index));
    storyNote.text(step.text);
    updateView(step.time);
  }

  function clearStep() {
    focus = null;
    stepButtons.attr("aria-pressed", "false");
    storyNote.text("Exploring on your own. Choose a step above to return to the story.");
  }

  function selectTime(index) {
    active = index;
    const row = rows[active];
    const label = formatTime(row.time) + " PST";
    const hourlyView = resolution.property("value") === "hourly";
    timeLabel.text(hourlyView ? "Hour starting " + label : "Scan at " + label);
    const series = row[measure()];
    const describe = (value, prefix) => value === undefined ? "No measurement"
      : prefix + number(value) + " " + unit();
    slider.property("value", active).attr("aria-valuetext", label + ". " + fires.map((fire, i) =>
      fire.name + " " + describe(series[i], "")).join(". "));
    valueLabels.text((_, i) => describe(series[i], measure() === "energy" ? "total " : ""));
    if (!cursor) return;
    cursor.attr("x1", x(row.time)).attr("x2", x(row.time));
    highlights.attr("cx", x(row.time))
      .attr("visibility", (_, i) => series[i] === undefined ? "hidden" : "visible")
      .attr("cy", (_, i) => series[i] === undefined ? 0 : y(series[i]));
  }

  function annotations(early, plotFrac) {
    const m = measure();
    const scanView = resolution.property("value") === "scan";
    const list = [];
    const point = (fireIndex, time) => {
      const row = rows[rowIndexAt(rows, time)];
      return { time: row.time, value: row[m][fireIndex] };
    };
    if (m === "power") {
      if (early) {
        list.push({ id: "detect-0", fire: 0, ...point(0, P.first), title: "Palisades first detected",
          sub: formatTime(P.first), anchor: "start", dx: 0, labelFrac: .6 });
        list.push({ id: "detect-1", fire: 1, ...point(1, E.first), title: "Eaton first detected",
          sub: formatTime(E.first), anchor: "end", dx: -10, labelFrac: .14 });
      }
      [P, E].forEach((stat, i) => {
        const peak = scanView ? stat.peakScan : stat.peakHour;
        if (peak.time < rows[0].time || peak.time > rows.at(-1).time) return;
        const eatonUp = scanView || !early;
        list.push({
          id: "peak-" + i, fire: i,
          ...point(i, peak.time), title: fires[i].name + " peak", sub: oneDecimal(peak.value) + " GW · " + formatTime(peak.time),
          anchor: i === 0 || eatonUp ? "start" : "end", dx: i === 0 || eatonUp ? 10 : -10,
          labelFrac: i === 0 ? null : (eatonUp ? .64 : .5),
        });
      });
    } else {
      [P, E].forEach((stat, i) => {
        if (stat.half < rows[0].time || stat.half > rows.at(-1).time) return;
        const marker = point(i, stat.half);
        list.push({
          id: "half-" + i, fire: i, ...marker,
          title: "Half of " + possessive(fires[i].name) + " energy", sub: "released by " + formatTime(stat.half),
          anchor: i === 0 ? "end" : "start", dx: i === 0 ? -10 : 10,
          labelFrac: i === 0 ? plotFrac(marker.value) + .12
            : plotFrac(marker.value) - .13 > .1 ? plotFrac(marker.value) - .13 : plotFrac(marker.value) + .14,
        });
        const end = rows.at(-1);
        list.push({
          id: "total-" + i, fire: i, time: end.time, value: end.energy[i],
          title: whole(end.energy[i]) + " TJ", sub: early ? "by end of Jan 8" : "measured in total",
          anchor: "end", dx: -4, dy: -22,
        });
      });
    }
    return list;
  }

  function drawChart() {
    const { width, height } = stage.getBoundingClientRect();
    if (!width || !height || !rows) return;
    const left = 46, top = 26, right = width - 14, bottom = height - 29;
    const early = range.property("value") === "early";
    const m = measure();
    x = d3.scaleUtc().domain(d3.extent(rows, row => row.time)).range([left, right]);
    const maximum = d3.max(rows, row => d3.max(row[m]));
    y = d3.scaleLinear().domain([0, maximum]).nice().range([bottom, top]);
    const plotFrac = value => (value - y.domain()[0]) / (y.domain()[1] - y.domain()[0]);
    chart.attr("viewBox", "0 0 " + width + " " + height);
    chart.selectAll("*").remove();

    const defs = chart.append("defs");
    defs.append("pattern").attr("id", "gap-hatch").attr("width", 6).attr("height", 6)
      .attr("patternUnits", "userSpaceOnUse").attr("patternTransform", "rotate(45)")
      .append("line").attr("y2", 6).attr("stroke", "#c9c5b8").attr("stroke-width", 2);

    const [start, end] = x.domain().map(Number);
    const nights = d3.range(Date.parse("2025-01-06T17:00:00-08:00"), end, 24 * hour)
      .map(dusk => [Math.max(dusk, start), Math.min(dusk + 14 * hour, end)])
      .filter(([a, b]) => b > a);
    const nightGroup = chart.append("g");
    nightGroup.selectAll("rect").data(nights).join("rect").attr("class", "night-band")
      .attr("x", d => x(d[0])).attr("width", d => x(d[1]) - x(d[0])).attr("y", top).attr("height", bottom - top);
    nightGroup.selectAll("text").data(nights.filter(d => x(d[1]) - x(d[0]) > 46)).join("text")
      .attr("class", "night-label").attr("x", d => x(d[0]) + 5).attr("y", bottom - 6).text("Night");

    if (m === "power" && early && gap) {
      const band = chart.append("g").attr("class", "annotation gap").attr("data-id", "gap");
      band.append("rect").attr("class", "gap-band").attr("x", x(gap.start)).attr("y", top)
        .attr("width", Math.max(2, x(gap.end) - x(gap.start))).attr("height", bottom - top);
      band.append("text").attr("x", x(gap.end) + 6).attr("y", top + 12).attr("fill", fires[0].color)
        .text("No Palisades reading");
      band.append("text").attr("class", "sub").attr("x", x(gap.end) + 6).attr("y", top + 26)
        .text("for " + Math.round((gap.end - gap.start) / 60_000) + " minutes");
    }

    chart.append("g").attr("class", "axis y-axis").attr("transform", "translate(" + left + ",0)")
      .call(d3.axisLeft(y).ticks(5).tickSize(left - right).tickPadding(8).tickFormat(d3.format(",")))
      .call(axis => axis.select(".domain").remove());
    chart.append("text").attr("class", "axis-title").attr("x", left - 40).attr("y", top - 12)
      .text(m === "power" ? "Fire radiative power (GW)" : "Energy released so far (TJ)");

    const tickStep = early ? 12 * hour : (width < 500 ? 48 : 24) * hour;
    const firstTick = Math.ceil((start - pstOffset) / tickStep) * tickStep + pstOffset;
    const ticks = d3.range(firstTick, end, tickStep);
    if (!ticks.length || x(ticks[0]) - left > (early ? 83 : 55)) ticks.unshift(start);
    chart.append("g").attr("class", "axis x-axis").attr("transform", "translate(0," + bottom + ")")
      .call(d3.axisBottom(x).tickValues(ticks).tickFormat(time => {
        if (!early) return localDay.format(time);
        if (width < 510 && (time - pstOffset) % (24 * hour) === 0) return localDay.format(time);
        return formatTime(time).replace(":00", "");
      }).tickSizeOuter(0));

    fires.forEach((fire, i) => {
      const line = d3.line().defined(row => row[m][i] !== undefined)
        .x(row => x(row.time)).y(row => y(row[m][i]));
      chart.append("path").datum(rows).attr("d", line).attr("fill", "none")
        .attr("stroke", fire.color).attr("stroke-width", 2).attr("stroke-dasharray", fire.dash ?? null);
      if (m === "power") {
        chart.append("g").selectAll("circle").data(rows.filter(row => row.power[i] !== undefined))
          .join("circle").attr("cx", row => x(row.time)).attr("cy", row => y(row.power[i]))
          .attr("r", resolution.property("value") === "hourly" ? 2 : 1.05).attr("fill", fire.color);
      }
    });

    drawAnnotations(annotations(early, plotFrac), { left, right, top, bottom });

    cursor = chart.append("line").attr("y1", top).attr("y2", bottom).attr("stroke", "#354640")
      .attr("stroke-width", 1).attr("stroke-dasharray", "3 3");
    highlights = chart.append("g").selectAll("circle").data(fires).join("circle")
      .attr("r", 5).attr("fill", fire => fire.color).attr("stroke", "#faf8f4").attr("stroke-width", 2);
    chart.append("rect").attr("x", left).attr("y", top).attr("width", right - left)
      .attr("height", bottom - top).attr("fill", "transparent").attr("class", "chart-target")
      .on("pointermove pointerdown", event => {
        if (event.type === "pointermove" && event.pointerType === "touch") return;
        selectTime(nearest(rows, +x.invert(d3.pointer(event, chart.node())[0])));
      });
    selectTime(active);
  }

  function drawAnnotations(list, box) {
    list.forEach(note => {
      if (note.value === undefined) return;
      const color = fires[note.fire].color;
      const px = x(note.time);
      const py = y(note.value);
      let anchor = note.anchor;
      let lx = px + note.dx;
      const ly = note.labelFrac != null
        ? Math.max(box.top + 12, y(y.domain()[0] + note.labelFrac * (y.domain()[1] - y.domain()[0])))
        : py + (note.dy ?? 4);
      const g = chart.append("g").attr("class", "annotation").attr("data-id", note.id)
        .classed("focus", note.id === focus)
        .attr("opacity", focus && note.id !== focus ? .35 : 1);
      const leader = g.append("line").attr("stroke", color);
      g.append("circle").attr("cx", px).attr("cy", py).attr("r", 4.5).attr("fill", color);
      const title = g.append("text").attr("y", ly).attr("fill", color).text(note.title);
      const sub = g.append("text").attr("class", "sub").attr("y", ly + 14).text(note.sub);
      const textWidth = Math.max(title.node().getComputedTextLength(), sub.node().getComputedTextLength());
      if (anchor === "start" && lx + textWidth > box.right) { anchor = "end"; lx = px - Math.abs(note.dx || 6); }
      if (anchor === "end" && lx - textWidth < box.left) { anchor = "start"; lx = px + Math.abs(note.dx || 6); }
      g.selectAll("text").attr("x", lx).attr("text-anchor", anchor);
      if (Math.abs(ly - py) > 18) {
        const above = ly < py;
        leader.attr("x1", px).attr("y1", py + (above ? -5 : 5))
          .attr("x2", lx).attr("y2", above ? ly + 18 : ly - 13);
      } else {
        leader.remove();
      }
    });
  }

  function updateView(targetTime) {
    const previous = targetTime ?? rows?.[active].time;
    const source = resolution.property("value") === "hourly" ? hourly : scans;
    rows = range.property("value") === "early" ? source.filter(row => row.time < earlyEnd) : source;
    active = previous === undefined
      ? d3.maxIndex(rows, row => d3.sum(row.power))
      : targetTime !== undefined ? rowIndexAt(rows, targetTime) : nearest(rows, previous);
    slider.attr("min", 0).attr("max", rows.length - 1).attr("step", 1).property("disabled", false);
    drawChart();
  }

  [measureSelect, range, resolution].forEach(select => select.on("change", () => {
    clearStep();
    updateView();
  }).property("disabled", false));
  slider.on("input", event => selectTime(+event.target.value));
  stepButtons.on("click", function () { setStep(+this.dataset.step); });
  setStep(0);
  new ResizeObserver(() => drawChart()).observe(stage);
}

const smokeStories = [
  {
    text: "Four and a half hours after ignition, the Palisades plume streams south over Santa Monica Bay. Look at its core on the AOD layer: it is gray. The smoke closest to the fire is so thick that the algorithm mistakes it for cloud and returns no reading.",
    callout: { lon: -118.66, lat: 33.78, title: "Plume core: no reading", dx: -18, dy: 64, anchor: "end" },
  },
  {
    text: "The next morning, a layer of cloud covers the coast. Most of the map returns no aerosol reading at all, at the very moment both fires are burning. Switch to the satellite image to see the clouds.",
    banner: true,
  },
  {
    text: "By afternoon the clouds have thinned and the full plume is visible. Offshore winds have pushed it southwest past the edge of our map, more than 100 miles out over the Pacific. The thickest smoke, outlined, sits right beside the two fires.",
    callout: { lon: -119.85, lat: 32.98, title: "Smoke 100+ miles offshore", dx: 20, dy: -46, anchor: "start" },
  },
  {
    text: "On January 9, two separate plumes curl out to sea. The highest aerosol reading in our data, an AOD of 3.9, sits near the Eaton Fire, dozens of times the map’s typical reading. Again, the core of the western plume is gray: too thick to measure.",
    callout: { lon: -118.65, lat: 33.80, title: "Plume core: no reading", dx: -18, dy: 64, anchor: "end" },
  },
  {
    text: "By January 10 the winds have eased and only a thin haze remains near the coast. From orbit it looks almost over. On the ground, both fires kept burning until they were fully contained on January 31.",
  },
];

async function startSmoke() {
  const [coast, grid] = await Promise.all([
    d3.json("./data/socal_coastline.geojson"), d3.json("./data/prototype-grids.json"),
  ]);
  const snapshots = grid.snapshots;
  const columns = grid.columns;
  const gridRows = snapshots[0].aod.length / columns;
  const layer = d3.select("#smoke-layer");
  const detail = d3.select("#smoke-detail");
  const stage = d3.select("#map-stage").node();
  const canvas = d3.select("#map-raster").node();
  const context = canvas.getContext("2d");
  const map = d3.select("#smoke-map");
  const captionTime = d3.select("#smoke-caption .caption-time");
  const captionText = d3.select("#smoke-caption .caption-text");
  const play = d3.select("#smoke-play");
  const inspectHint = "Hover or tap the map to inspect an aerosol measurement.";
  const aerosolColor = d3.scaleLinear().domain([0, 1.25, 2.5])
    .range(["#f5f0de", "#e9a758", "#5b204a"]).clamp(true);

  const contourPath = map.append("path").attr("class", "smoke-contour");
  const coastPath = map.append("path").attr("class", "coast");
  const ocean = map.append("text").attr("class", "ocean-label").text("Pacific Ocean");
  const locations = map.append("g").selectAll("g").data(fires).join("g").attr("class", "map-location");
  locations.append("circle").attr("r", 2.6);
  locations.append("text").attr("x", (_, i) => i ? 6 : -6).attr("y", -7)
    .attr("text-anchor", (_, i) => i ? "start" : "end").text(fire => fire.name);
  const callout = map.append("g").attr("class", "map-callout");
  const banner = map.append("g").attr("class", "map-banner");
  const cellOutline = map.append("polygon").attr("class", "cell-outline").attr("visibility", "hidden");

  const contourGenerator = d3.contours().size([columns, gridRows]).thresholds([1]);
  snapshots.forEach(scene => {
    scene.coverage = scene.aod.filter(value => value !== null).length / scene.aod.length;
    const [thick] = contourGenerator(scene.aod.map(value => value ?? 0));
    scene.contour = thick.coordinates.filter(polygon => Math.abs(d3.polygonArea(polygon[0])) >= 4);
  });

  let current = snapshots.findIndex(scene => scene.time.startsWith("2025-01-07"));
  if (current < 0) current = 0;
  let projection, points, cells, centers, hitIndex, timer = null;

  const steps = d3.select("#smoke-steps").selectAll("button").data(snapshots).join("button")
    .attr("type", "button").attr("class", "snapshot")
    .on("click", (_, scene) => { stopPlaying(); select(snapshots.indexOf(scene)); });
  steps.append("span").attr("class", "when").text(scene => clock(Date.parse(scene.time)));
  steps.append("span").text(scene => localDay.format(Date.parse(scene.time)));
  steps.append("span").attr("class", "coverage").attr("aria-hidden", "true")
    .append("i").style("width", scene => (scene.coverage * 100).toFixed(1) + "%");
  steps.append("span").attr("class", "coverage-label")
    .text(scene => Math.round(scene.coverage * 100) + "% measured");

  function gridToScreen([gx, gy]) {
    const c = Math.min(Math.max(Math.floor(gx), 0), columns - 1);
    const r = Math.min(Math.max(Math.floor(gy), 0), gridRows - 1);
    const fx = gx - c, fy = gy - r;
    const stride = columns + 1;
    const p00 = points[r * stride + c], p01 = points[r * stride + c + 1];
    const p10 = points[(r + 1) * stride + c], p11 = points[(r + 1) * stride + c + 1];
    return [
      (1 - fy) * ((1 - fx) * p00[0] + fx * p01[0]) + fy * ((1 - fx) * p10[0] + fx * p11[0]),
      (1 - fy) * ((1 - fx) * p00[1] + fx * p01[1]) + fy * ((1 - fx) * p10[1] + fx * p11[1]),
    ];
  }

  function select(index) {
    current = index;
    steps.attr("aria-pressed", (_, i) => String(i === current));
    const scene = snapshots[current];
    captionTime.text(formatTime(Date.parse(scene.time)) + " PST · " + Math.round(scene.coverage * 100) + "% of the map measured");
    captionText.text(smokeStories[current]?.text ?? "");
    drawSmoke();
  }

  function drawSmoke() {
    if (!cells) return;
    const scene = snapshots[current];
    const isAod = layer.property("value") === "aod";
    d3.select("#smoke-legend").property("hidden", !isAod);
    d3.select(stage).classed("image-layer", !isAod);
    detail.text(inspectHint);
    cellOutline.attr("visibility", "hidden");
    context.clearRect(0, 0, canvas.width, canvas.height);
    cells.forEach((vertices, i) => {
      const value = scene.aod[i];
      const pixel = isAod
        ? (value === null ? "#657474" : aerosolColor(value))
        : "#" + scene.rgb.slice(i * 6, i * 6 + 6);
      context.beginPath();
      vertices.forEach(([px, py], corner) => {
        if (corner === 0) context.moveTo(px, py);
        else context.lineTo(px, py);
      });
      context.closePath();
      context.fillStyle = pixel;
      context.strokeStyle = pixel;
      context.lineWidth = .7;
      context.fill();
      context.stroke();
    });

    const line = d3.line();
    contourPath.attr("d", scene.contour.flatMap(polygon =>
      polygon.map(ring => line(ring.map(gridToScreen)) + "Z")).join(""));

    const story = smokeStories[current] ?? {};
    callout.selectAll("*").remove();
    if (story.callout) {
      const [cx, cy] = projection([story.callout.lon, story.callout.lat]);
      const tx = cx + story.callout.dx, ty = cy + story.callout.dy;
      callout.append("line").attr("x1", cx).attr("y1", cy).attr("x2", tx).attr("y2", ty + (ty > cy ? -12 : 4));
      callout.append("circle").attr("cx", cx).attr("cy", cy).attr("r", 4)
        .attr("fill", "none").attr("stroke", "#152a30").attr("stroke-width", 1.5);
      callout.append("text").attr("x", tx).attr("y", ty).attr("text-anchor", story.callout.anchor)
        .text(story.callout.title);
    }
    banner.selectAll("*").remove();
    if (story.banner) {
      const width = stage.clientWidth;
      const text = banner.append("text").attr("x", width / 2).attr("y", 30).attr("text-anchor", "middle")
        .text(Math.round((1 - scene.coverage) * 100) + "% of the map: no aerosol reading");
      const box = text.node().getBBox();
      banner.insert("rect", "text").attr("x", box.x - 12).attr("y", box.y - 7)
        .attr("width", box.width + 24).attr("height", box.height + 14).attr("rx", 4);
    }
  }

  function layoutMap() {
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    if (!width || !height) return;
    const base = d3.geoMercator().scale(1).translate([0, 0]);
    const northwest = base([-120.30, 35.0]);
    const southeast = base([-117.0, 32.8]);
    const scale = Math.max(width / (southeast[0] - northwest[0]),
      height / (southeast[1] - northwest[1]));
    projection = base.scale(scale).translate([
      (width - scale * (northwest[0] + southeast[0])) / 2,
      (height - scale * (northwest[1] + southeast[1])) / 2,
    ]).clipExtent([[0, 0], [width, height]]);
    const density = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * density);
    canvas.height = Math.round(height * density);
    context.setTransform(density, 0, 0, density, 0, 0);
    points = grid.vertices.map(projection);
    cells = snapshots[0].aod.map((_, i) => {
      const cell = i + Math.floor(i / columns);
      return [points[cell], points[cell + 1], points[cell + columns + 2], points[cell + columns + 1]];
    });
    centers = cells.map(vertices => d3.polygonCentroid(vertices));
    hitIndex = d3.Delaunay.from(centers);

    map.attr("viewBox", "0 0 " + width + " " + height);
    coastPath.attr("d", d3.geoPath(projection)(coast));
    locations.attr("transform", fire => "translate(" + projection(fire.location) + ")");
    const [oceanX, oceanY] = projection([-119.98, 33.44]);
    ocean.attr("x", oceanX).attr("y", oceanY);
    drawSmoke();
  }

  function stopPlaying() {
    if (timer) timer.stop();
    timer = null;
    play.text("▶ Play").attr("aria-label", "Play the snapshots in order");
  }

  play.on("click", () => {
    if (timer) return stopPlaying();
    if (current === snapshots.length - 1) select(0);
    play.text("❚❚ Pause").attr("aria-label", "Pause the snapshots");
    timer = d3.interval(() => {
      if (current >= snapshots.length - 1) return stopPlaying();
      select(current + 1);
      if (current === snapshots.length - 1) stopPlaying();
    }, 4500);
  }).property("disabled", false);

  map.on("pointermove pointerdown", event => {
    if (!hitIndex) return;
    const point = d3.pointer(event, map.node());
    const closest = hitIndex.find(...point);
    const cell = [closest, ...hitIndex.neighbors(closest)]
      .find(index => d3.polygonContains(cells[index], point));
    if (cell === undefined) {
      cellOutline.attr("visibility", "hidden");
      detail.text(inspectHint);
      return;
    }
    const value = snapshots[current].aod[cell];
    const [lon, lat] = projection.invert(centers[cell]);
    detail.text((value === null ? "No AOD reading (cloud or very thick smoke)" : "AOD " + number(value))
      + " · " + lat.toFixed(2) + "° N, " + Math.abs(lon).toFixed(2) + "° W");
    cellOutline.attr("points", cells[cell].map(vertex => vertex.join(",")).join(" "))
      .attr("visibility", "visible");
  }).on("pointerleave", () => {
    cellOutline.attr("visibility", "hidden");
    detail.text(inspectHint);
  });
  layer.on("change", drawSmoke).property("disabled", false);
  select(current);
  layoutMap();
  new ResizeObserver(layoutMap).observe(stage);
}

const groundTruth = {
  acres: [23448, 14021],
  structures: [6837, 9414],
  deaths: [12, 19],
};

function startToll(stats) {
  const [P, E] = stats;
  const perHundredAcres = groundTruth.structures.map((s, i) => 100 * s / groundTruth.acres[i]);
  const groups = [
    {
      title: "What the satellite measured",
      rows: [
        { label: "Peak radiative power", note: "hourly mean, GW", values: [P.peakHour.value, E.peakHour.value], format: oneDecimal },
        { label: "Radiant energy measured", note: "Jan 7–12, terajoules", values: [P.total, E.total], format: whole },
      ],
    },
    {
      title: "What happened on the ground",
      ground: true,
      rows: [
        { label: "Area burned", note: "acres", values: groundTruth.acres, format: whole },
        { label: "Structures destroyed", note: "homes and buildings", values: groundTruth.structures, format: whole },
        { label: "Lives lost", note: "confirmed deaths", values: groundTruth.deaths, format: whole },
        { label: "Structures destroyed per 100 acres", note: "how much was in the fire’s path", values: perHundredAcres, format: whole },
      ],
    },
  ];

  const root = d3.select("#toll-chart");
  const groupSel = root.selectAll(".toll-group").data(groups).join("div").attr("class", "toll-group");
  groupSel.append("h3").text(group => group.title);
  const rowSel = groupSel.selectAll(".toll-row").data(group => group.rows.map(row => ({ ...row, ground: group.ground })))
    .join("div").attr("class", "toll-row")
    .classed("hidden-row", row => row.ground);
  const label = rowSel.append("div").attr("class", "toll-label").text(row => row.label);
  label.append("small").text(row => row.note);
  const bars = rowSel.append("div").attr("class", "toll-bars");
  const bar = bars.selectAll(".toll-bar").data(row => fires.map((fire, i) => ({ row, fire, i })))
    .join("div").attr("class", d => "toll-bar " + d.fire.name.toLowerCase());
  bar.append("span").attr("class", "bar")
    .style("width", d => (80 * d.row.values[d.i] / d3.max(d.row.values)).toFixed(2) + "%");
  const value = bar.append("span").attr("class", "value").text(d => d.row.format(d.row.values[d.i]));
  value.append("span").attr("class", "who").text(d => " " + d.fire.name);

  d3.select("#stat-peak").text(Math.round(P.peakHour.value) + " GW");
  d3.select("#stat-ratio").text(oneDecimal(P.total / E.total) + "×");

  const guessButtons = d3.selectAll(".guess-button");
  guessButtons.on("click", function () {
    const guess = this.dataset.guess;
    guessButtons.property("disabled", true).classed("chosen", function () { return this.dataset.guess === guess; });
    d3.select("#guess-result").text(guess === "Eaton"
      ? "Right: Eaton. The satellite data alone would have pointed the other way. Here is how big the gap was."
      : "That’s what the satellite data suggests, but it was Eaton. Here is how big the gap was.");
    rowSel.filter(row => row.ground).each(function (row, i) {
      setTimeout(() => {
        d3.select(this).classed("hidden-row", false);
      }, 250 + i * 450);
    });
    d3.select("#toll-note").property("hidden", false);
  });
}

function startVideo() {
  const frame = d3.select("#video-frame");
  const id = (frame.attr("data-youtube-id") || "").trim();
  if (!id) return;
  frame.selectAll("*").remove();
  frame.append("iframe")
    .attr("src", "https://www.youtube-nocookie.com/embed/" + encodeURIComponent(id))
    .attr("title", "Fire From Orbit: 2-minute walkthrough")
    .attr("allow", "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture")
    .attr("allowfullscreen", "");
}

startVideo();
loadFireData().then(data => {
  startFire(data);
  startToll(data.stats);
}).catch(error => showError("#fire-error",
  "Could not load the fire observations. Open index.html through a local web server.", error));
startSmoke().catch(error => showError("#smoke-error",
  "Could not load the smoke snapshots. Open index.html through a local web server.", error));

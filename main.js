"use strict";

const fires = [
  { name: "Palisades", color: "#14669f", location: [-118.55, 34.07] },
  { name: "Eaton", color: "#af401c", location: [-118.10, 34.19], dash: "6 4" },
];
const confidenceLevels = new Set(["good", "saturated", "cloudy", "high_prob", "med_prob"]);
const fiveMinutes = 5 * 60_000;
const hour = 60 * 60_000;
const pstOffset = 8 * hour;
const localTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const localDay = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles", month: "short", day: "numeric",
});
const formatTime = time => localTime.format(time).replace(/ at |, /, " · ");
const number = d3.format(",.2~f");

function parseFire(row) {
  if (!fires.some(fire => fire.name === row.fire) || !confidenceLevels.has(row.confidence)) return null;
  const time = Date.parse(row.time_utc);
  if (!Number.isFinite(time)) return null;
  // GOES records the scan start a few seconds after :01, :06, and so on.
  const slot = Math.floor((time - 60_000) / fiveMinutes) * fiveMinutes + 60_000;
  const power = row.frp_mw.trim() === "" ? undefined : +row.frp_mw;
  return { time: slot, fire: row.fire, power: Number.isFinite(power) && power >= 0 ? power : undefined };
}

function showError(id, message, error) {
  d3.select(id).property("hidden", false).text(message);
  console.error(error);
}

async function startFire() {
  const detections = await d3.csv("./data/fires.csv", parseFire);
  const [first, last] = d3.extent(detections, row => row.time);
  if (first === undefined) throw new Error("The fire CSV contains no usable detections.");
  const totals = d3.rollup(detections.filter(row => row.power !== undefined),
    rows => d3.sum(rows, row => row.power) / 1000, row => row.time, row => row.fire);
  const scans = d3.range(first, last + fiveMinutes, fiveMinutes).map(time => ({
    time,
    values: fires.map(fire => totals.get(time)?.get(fire.name)),
  }));
  const hourly = Array.from(d3.group(scans, scan => +d3.utcHour.floor(scan.time)), ([time, rows]) => ({
    time,
    values: fires.map((_, i) => d3.mean(rows, row => row.values[i])),
  }));
  const earlyEnd = Date.parse("2025-01-09T00:00:00-08:00");
  const range = d3.select("#fire-period");
  const resolution = d3.select("#fire-resolution");
  const slider = d3.select("#fire-slider");
  const timeLabel = d3.select("#fire-time");
  const values = d3.select("#fire-values").selectAll("li").data(fires).join("li");
  values.append("span").attr("class", "series-line").attr("aria-hidden", "true")
    .style("color", fire => fire.color).classed("dashed", fire => !!fire.dash);
  values.append("span").text(fire => fire.name);
  const valueLabels = values.append("strong");
  const stage = d3.select("#timeline-stage").node();
  const chart = d3.select("#timeline");
  const nearest = d3.bisector(row => row.time).center;
  let rows;
  let active;
  let x, y, cursor, highlights;

  function selectTime(index) {
    active = index;
    const row = rows[active];
    const label = formatTime(row.time) + " PST";
    timeLabel.text(resolution.property("value") === "hourly" ? "Hour starting " + label : "Scan at " + label);
    slider.property("value", active).attr("aria-valuetext", label + ". " + fires.map((fire, i) => {
      const value = row.values[i];
      return fire.name + " " + (value === undefined ? "no measurement" : number(value) + " gigawatts");
    }).join(". "));
    valueLabels.text((_, i) => row.values[i] === undefined ? "No measurement" : number(row.values[i]) + " GW");
    if (!cursor) return;
    cursor.attr("x1", x(row.time)).attr("x2", x(row.time));
    highlights.attr("cx", x(row.time))
      .attr("visibility", (_, i) => row.values[i] === undefined ? "hidden" : "visible")
      .attr("cy", (_, i) => row.values[i] === undefined ? 0 : y(row.values[i]));
  }

  function drawChart() {
    const { width, height } = stage.getBoundingClientRect();
    if (!width || !height || !rows) return;
    const left = 38, top = 14, right = width - 21, bottom = height - 29;
    x = d3.scaleUtc().domain(d3.extent(rows, row => row.time)).range([left, right]);
    const maximum = d3.max(rows, row => d3.max(row.values));
    y = d3.scaleLinear().domain([0, maximum]).nice().range([bottom, top]);
    chart.attr("viewBox", "0 0 " + width + " " + height);
    chart.selectAll("*").remove();
    chart.append("g").attr("class", "axis y-axis").attr("transform", "translate(" + left + ",0)")
      .call(d3.axisLeft(y).ticks(5).tickSize(left - right).tickPadding(8))
      .call(axis => axis.select(".domain").remove());
    const start = rows[0].time;
    const end = rows.at(-1).time;
    const early = range.property("value") === "early";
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
      const line = d3.line().defined(row => row.values[i] !== undefined)
        .x(row => x(row.time)).y(row => y(row.values[i]));
      chart.append("path").datum(rows).attr("d", line).attr("fill", "none")
        .attr("stroke", fire.color).attr("stroke-width", 2).attr("stroke-dasharray", fire.dash ?? null);
      chart.append("g").selectAll("circle").data(rows.filter(row => row.values[i] !== undefined))
        .join("circle").attr("cx", row => x(row.time)).attr("cy", row => y(row.values[i]))
        .attr("r", resolution.property("value") === "hourly" ? 2 : 1.05).attr("fill", fire.color);
    });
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

  function updateView() {
    const previous = rows?.[active].time;
    const source = resolution.property("value") === "hourly" ? hourly : scans;
    rows = range.property("value") === "early" ? source.filter(row => row.time < earlyEnd) : source;
    active = previous === undefined
      ? d3.maxIndex(rows, row => d3.sum(row.values))
      : nearest(rows, previous);
    slider.attr("min", 0).attr("max", rows.length - 1).attr("step", 1).property("disabled", false);
    drawChart();
  }

  range.on("change", updateView).property("disabled", false);
  resolution.on("change", updateView).property("disabled", false);
  slider.on("input", event => selectTime(+event.target.value));
  updateView();
  new ResizeObserver(drawChart).observe(stage);
}

async function startSmoke() {
  const [coast, grid] = await Promise.all([
    d3.json("./data/socal_coastline.geojson"), d3.json("./data/prototype-grids.json"),
  ]);
  const snapshots = grid.snapshots;
  const selector = d3.select("#smoke-time");
  const layer = d3.select("#smoke-layer");
  const detail = d3.select("#smoke-detail");
  const stage = d3.select("#map-stage").node();
  const canvas = d3.select("#map-raster").node();
  const context = canvas.getContext("2d");
  const map = d3.select("#smoke-map");
  const coastPath = map.append("path").attr("class", "coast");
  const ocean = map.append("text").attr("class", "ocean-label").text("Pacific Ocean");
  const locations = map.append("g").selectAll("g").data(fires).join("g").attr("class", "map-location");
  locations.append("circle").attr("r", 2.6);
  locations.append("text").attr("x", (_, i) => i ? 6 : -6).attr("y", -7)
    .attr("text-anchor", (_, i) => i ? "start" : "end").text(fire => fire.name);
  const cellOutline = map.append("polygon").attr("class", "cell-outline").attr("visibility", "hidden");
  const inspectHint = "Hover or tap the map to inspect an aerosol measurement.";
  const aerosolColor = d3.scaleLinear().domain([0, 1.25, 2.5])
    .range(["#f5f0de", "#e9a758", "#5b204a"]).clamp(true);
  let projection, cells, centers, hitIndex;

  selector.selectAll("option").data(snapshots).join("option")
    .attr("value", (_, i) => i).text(scene => formatTime(Date.parse(scene.time)));
  selector.property("value", snapshots.findIndex(scene => scene.time.startsWith("2025-01-08T22")));
  if (selector.property("selectedIndex") < 0) selector.property("selectedIndex", 0);

  function drawSmoke() {
    if (!cells) return;
    const scene = snapshots[+selector.property("value")];
    const isAod = layer.property("value") === "aod";
    d3.select("#smoke-legend").property("hidden", !isAod);
    detail.text(isAod ? inspectHint : "GOES-18 true-color composite for the selected snapshot.");
    cellOutline.attr("visibility", "hidden");
    context.clearRect(0, 0, canvas.width, canvas.height);
    cells.forEach((vertices, i) => {
      const value = scene.aod[i];
      const pixel = isAod
        ? (value === null ? "#657474" : aerosolColor(value))
        : "#" + scene.rgb.slice(i * 6, i * 6 + 6);
      context.beginPath();
      vertices.forEach(([x, y], corner) => {
        if (corner === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      });
      context.closePath();
      context.fillStyle = pixel;
      context.strokeStyle = pixel;
      context.lineWidth = .7;
      context.fill();
      context.stroke();
    });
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
    const points = grid.vertices.map(projection);
    const columns = grid.columns;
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

  map.on("pointermove pointerdown", event => {
    if (!hitIndex || layer.property("value") !== "aod") return;
    const point = d3.pointer(event, map.node());
    const closest = hitIndex.find(...point);
    const cell = [closest, ...hitIndex.neighbors(closest)]
      .find(index => d3.polygonContains(cells[index], point));
    if (cell === undefined) {
      cellOutline.attr("visibility", "hidden");
      detail.text(inspectHint);
      return;
    }
    const value = snapshots[+selector.property("value")].aod[cell];
    const [lon, lat] = projection.invert(centers[cell]);
    detail.text((value === null ? "No AOD measurement" : "AOD " + number(value))
      + " · " + lat.toFixed(2) + "° N, " + Math.abs(lon).toFixed(2) + "° W");
    cellOutline.attr("points", cells[cell].map(vertex => vertex.join(",")).join(" "))
      .attr("visibility", "visible");
  }).on("pointerleave", () => {
    cellOutline.attr("visibility", "hidden");
    if (layer.property("value") === "aod") detail.text(inspectHint);
  });
  selector.on("change", drawSmoke).property("disabled", false);
  layer.on("change", drawSmoke).property("disabled", false);
  layoutMap();
  new ResizeObserver(layoutMap).observe(stage);
}

startFire().catch(error => showError("#fire-error",
  "Could not load the fire observations. Open index.html through Live Server.", error));
startSmoke().catch(error => showError("#smoke-error",
  "Could not load the smoke snapshots. Open index.html through Live Server.", error));

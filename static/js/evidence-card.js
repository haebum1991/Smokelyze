/**
 * EED diagnosis 카드
 * 1) 지도의 (+) 메뉴 > EED diagnosis: 고른 위치에서 가장 가까운 오존(GAM-v2)·PM2.5(Smoke PM2.5) 측정소를 찾음 (aqs_list_*)
 * 2) Map 버튼: 그 자료의 레이어를 켜고 측정소로 이동
 * 3) 정보창의 EED diagnosis: 지도 왼쪽 절반의 작업공간에 그날의 증거 표. 오른쪽 절반은 지도이고, AI 분석을 요청하면 그 자리에 나올 예정
 * 지도가 쓰는 자료와, 그 지점의 HRRR, GEOS-CF, GOES AOD 시간별 값(Cloud Run이 PNG에서 읽음)을 쓴다 (BigQuery와 AI를 부르지 않음).
 * getEvidenceChecks의 기준은 챗봇 서버의 evidenceChecks (source_code/docker/fetch_aichat_go/evidence.go)와 같아야 한다. 한쪽을 고치면 함께 고친다.
 */

import { map } from "./map-init.js";
import { auth } from "./fb-init.js";
import { updateAuthButton } from "./signin.js";
import { ESML, currentDate, showAuthOverlay, clearHighlight, highlightLocation, fetchJson, getCacheBuster, mercatorToLngLat, urlPngHRRR, urlPngGEOSCF } from "./utils.js";
import { DATA_IMPORT_METHOD, DATASET_SOURCE_MAP, LAYER_TEMPLATES } from "./layers-def.js";
import { smartFmt } from "./layers-tooltip.js";
import { DescData, showHelpModal } from "./ui-param-desc.js";
import { convertToCSV, createExportButton, downloadFile } from "./ui-download.js";
import { HRRR_CONFIG, GEOSCF_CONFIG, GOES_CONFIG, getDisplayValue, isVisibleRasterValue } from "./raster-loader.js";
import { getSiteTimezone } from "./ui-tsplot.js";
import { fetchGeoJSON } from "./loader-fetch.js";
import { loadedGeoJSON, loadedSources } from "./loader-state.js";
import { showErrorToast } from "./loader-ui.js";
import { logUserAction } from "./fb-logging.js";
import { state } from "./ui-state.js";

const CARD_ID = "EvidenceCard"; // Small card: nearest sites
const WORKSPACE_ID = "EvidenceWorkspace"; // Left half of the map: evidence
const BUTTON_ID = "MapPostBtnEED";
const LOAD_TIMEOUT_MS = 20000;
// layer: turned on if no layer of the dataset is on yet
const POLLUTANTS = {
    ozone: { label: "O3", list: "gam_v2", dataset: "gam-v2", idField: "AQS_O3", layer: "mda8-obs", dataName: "UW GAM-v2" },
    pm25: { label: "PM2.5", list: "pm_cbsa", dataset: "pm-cbsa", idField: "AQS_PM", layer: "pm25-obs", dataName: "UW Smoke PM2.5" }
};

// Hourly smoke models. prefix: in front of the product name on the server
const SMOKE_MODELS = [
    { ...HRRR_CONFIG.colmd, prefix: "", getUrls: urlPngHRRR },
    { ...HRRR_CONFIG.massden, prefix: "", getUrls: urlPngHRRR },
    { ...GEOSCF_CONFIG.pm25oc, prefix: "GEOS_CF_", getUrls: urlPngGEOSCF }
];

// The sources of the radius and the limit are in DescData["desc-evidence"]
const AOD = GOES_CONFIG["aod-east"];
const AOD_RADIUS_KM = 27.5;
const AOD_LIMIT = 0.2;

let nearestSites = {}; // Of the open card: { ozone: {p, coords, km}, pm25: {...} }
const siteLists = {}; // Downloaded site lists, kept until the page is reloaded
let pendingLngLat = null;
let requestId = 0; // Only the newest request may write to the card

// A missing value must stay "no data": Number(null) would become 0
const toNumber = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v))) ? null : Number(v);
const above = (value, limit) => (value === null || limit === null) ? null : value > limit;

// Names, fields, decimals and units are those of the layers, and the help texts are those of DescData. Do not write new terms here
const getTerm = (id) => LAYER_TEMPLATES.find(t => t.id === id);
const getValue = (p, id) => toNumber(p[getTerm(id).field]);
const withUnit = (id, value) => value === null ? "NA" : `${smartFmt(value, getTerm(id).field, "")} ${getTerm(id).unit}`;

// A 0/1 value. meaning: what 1 stands for
function getFlagCheck(p, field, item, meaning) {
    const flag = toNumber(p[field]);
    return { item, value: flag === null ? "NA" : String(flag), limit: `= 1 (${meaning})`, met: flag === null ? null : flag === 1 };
}

const getHmsCheck = (p) => getFlagCheck(p, "HMS", "HMS", "overhead");

function getPmCritCheck(p, critId) {
    const pm = getValue(p, "pm25-obs");
    const crit = getValue(p, critId);
    return { item: getTerm("pm25-obs").title, value: withUnit("pm25-obs", pm), limit: `> ${getTerm(critId).title} (${withUnit(critId, crit)})`, met: above(pm, crit) };
}

function getPmQuantCheck(p) {
    const quant = getValue(p, "pm25-quant");
    return { item: getTerm("pm25-quant").title, value: withUnit("pm25-quant", quant), limit: "> 97.5th percentile", met: above(quant, 97.5) };
}

/**
 * Yes/no items for O3. met: true, false, or null (no data)
 */
export function getEvidenceChecks(p) {
    const smo = getValue(p, "smo");
    const p975 = toNumber(p["p975"]);
    // SMO exists only for smoke days (HMS smoke and PM2.5 above the criteria), so the answer on other days is "No"
    const isNotSmokeDay = smo === null && toNumber(p["smoke"]) === 0;

    return [
        getHmsCheck(p),
        getPmCritCheck(p, "pm25-crit"),
        getPmQuantCheck(p),
        { item: getTerm("smo").title, value: withUnit("smo", smo), limit: "> 0 ppb", met: isNotSmokeDay ? false : above(smo, 0) },
        { item: getTerm("smo").title, value: withUnit("smo", smo), limit: `> 97.5th percentile (${withUnit("smo", p975)})`, met: isNotSmokeDay ? false : above(smo, p975) }
    ];
}

// Without a value or a threshold there is no answer
function getRemarkCell({ met }) {
    if (met === null) return `<td class="evidence-no">–</td>`;
    return met ? `<td class="evidence-yes">✓ Yes</td>` : `<td class="evidence-no">No</td>`;
}

function getDayValue(p, id, limit, limitName = "") {
    const value = getValue(p, id);
    return {
        item: getTerm(id).title,
        value: withUnit(id, value),
        limit: `> ${limit} ${getTerm(id).unit}${limitName && ` (${limitName})`}`,
        met: above(value, limit)
    };
}

/**
 * True if the model has data of that UTC hour for this place
 */
async function hasModelData({ productId, getUrls }, utcDate, hour, lng, lat) {
    const meta = await fetchJson(getUrls(utcDate, hour, productId).jsonUrl + getCacheBuster(utcDate), null);
    if (!meta?.extent_file) return false;
    const [xmin, xmax, ymin, ymax] = meta.extent_file;
    const [west, south] = mercatorToLngLat(xmin, ymin);
    const [east, north] = mercatorToLngLat(xmax, ymax);
    return lng >= west && lng <= east && lat >= south && lat <= north;
}

const getLocalDateFormat = (timeZone) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });

/**
 * Hours of the local day of the site with a value, as on the map. Only the number of hours matters, not how high the values are.
 * The files are by UTC day, and a local day in the US lies in two of them.
 * The server sends [{hour, value}] of the hours with a value, so an empty answer needs a check: no smoke, or no data?
 * Returns { hours, total, isPartial }, or null if it failed.
 * total: length of the local day, without the part that lies in a UTC day without data (then isPartial is true)
 */
async function getSmokeHours(model, date, lng, lat, timeZone) {
    const { sourceId, productId, prefix } = model;
    const nextDate = new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    const localDate = getLocalDateFormat(timeZone);

    // The second number is an hour of the UTC day that belongs to the local day. It stands for the whole part
    const days = await Promise.all([[date, 12], [nextDate, 0]].map(async ([utcDate, sampleHour]) => {
        const points = await fetchJson(`/api/bg?mode=raster&date=${utcDate}&product=${prefix}${productId}&lat=${lat}&lon=${lng}`, null);
        if (!points) return null;
        const isInLocalDay = (hour) => localDate.format(new Date(`${utcDate}T${String(hour).padStart(2, "0")}:00:00Z`)) === date;
        const hasData = points.length > 0 || await hasModelData(model, utcDate, sampleHour, lng, lat);
        return {
            hours: points.filter(({ hour, value }) =>
                isInLocalDay(hour) && isVisibleRasterValue(sourceId, getDisplayValue(sourceId, value), getTerm(sourceId), value)).length,
            total: hasData ? [...Array(24).keys()].filter(isInLocalDay).length : 0
        };
    }));
    if (days.includes(null)) return null;
    const [first, second] = days;
    return { hours: first.hours + second.hours, total: first.total + second.total, isPartial: !first.total || !second.total };
}

// result: undefined while loading, or the result of getSmokeHours
function getSmokeHoursCheck({ sourceId }, result) {
    const check = { item: getTerm(sourceId).title, limit: "≥ 1 hr (overhead)", met: null, helpId: sourceId };
    if (!result) return { ...check, value: result === null ? "Could not load" : "Loading…" };
    const { hours, total, isPartial } = result;
    if (!hours && isPartial) return { ...check, value: "NA" };
    return { ...check, value: `${hours} of ${total} hr`, met: hours >= 1 };
}

/**
 * Satellite AOD around the site: the server sends the mean within the radius for each hour that has one.
 * Returns those of the local day, or null if it failed
 */
async function getAodValues(date, lng, lat, timeZone) {
    const points = await fetchJson(`/api/bg?mode=raster&date=${date}&product=${AOD.productId}&lat=${lat}&lon=${lng}&lookforward=1&radius=${AOD_RADIUS_KM}`, null);
    const localDate = getLocalDateFormat(timeZone);
    return points && points.filter(p => localDate.format(new Date(`${p.date.replace(" ", "T")}:00Z`)) === date).map(p => p.value);
}

// values: undefined while loading, or the result of getAodValues
function getAodCheck(values) {
    const check = { item: getTerm(AOD.sourceId).title, limit: `> ${AOD_LIMIT} (background)`, met: null, helpId: AOD.sourceId };
    if (!values) return { ...check, value: values === null ? "Could not load" : "Loading…" };
    if (!values.length) return { ...check, value: "NA" };
    const mean = (values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(2);
    return { ...check, value: `${mean} (${values.length} hr)`, met: Number(mean) > AOD_LIMIT }; // The number on the screen is compared
}

// Rows with values from the server, in the order of the table
const HOURLY_ROWS = [
    ...SMOKE_MODELS.map(model => ({ load: (...site) => getSmokeHours(model, ...site), getCheck: (result) => getSmokeHoursCheck(model, result) })),
    { load: getAodValues, getCheck: getAodCheck }
];

// The same (?) button and help window as the layer list
function getHelpHTML(descId, descGroup, name) {
    return `<button type="button" class="drawer-help-btn action-evidence-help" data-desc="${descId}" data-group="${descGroup}" title="? ${ESML(name)}" aria-label="Help: ${ESML(name)}"><svg width="20" height="20" aria-hidden="true"><use xlink:href="#icon-help" /></svg></button>`;
}

function getInfoHTML(p, dataset, descGroup) {
    const name = document.querySelector(`#MapDataSelect option[value="${dataset}"]`)?.textContent || dataset;
    const pmDistance = toNumber(p["AQS_dist_km"]);
    const pmNote = pmDistance !== null && pmDistance >= 1 ? ` (${pmDistance.toFixed(0)} km from the O3 site)` : "";
    return `
        <dl class="evidence-info">
          <dt>Dataset</dt><dd><b>${ESML(name)}</b> ${getHelpHTML(dataset.endsWith("-pred") ? "purpose-prediction" : "general-info", "desc-published-intro", name)}</dd>
          <dt>Reference</dt><dd>${DescData[descGroup].find(d => d.id === "citation").desc}</dd>
          <dt>Date</dt><dd>${ESML(p["date"] || "NA")}</dd>
          <dt>State</dt><dd>${ESML(p["state"] || "NA")}</dd>
          <dt>Site name</dt><dd>${ESML(p["site_name"] || "NA")}</dd>
          ${p["AQS_O3"] ? `<dt>AQS O3</dt><dd>${ESML(p["AQS_O3"])}</dd>` : ""}
          <dt>AQS PM</dt><dd>${ESML(p["AQS_PM"] || "NA")}${pmNote}</dd>
        </dl>`;
}

/**
 * A cell that spans the following rows with the same key, or "" if the row above already covers it
 */
function getSpanCell(rows, i, getKey, tag, attrs, content) {
    const key = getKey(rows[i]);
    if (i > 0 && getKey(rows[i - 1]) === key) return "";
    let span = 1;
    while (rows[i + span] && getKey(rows[i + span]) === key) span++;
    return `<${tag} ${attrs}${span > 1 ? ` rowspan="${span}"` : ""}>${content}</${tag}>`;
}

function getLimitHTML({ item, limit, helpId }) {
    if (!helpId) return ESML(limit);
    return `<div class="evidence-limit-help">${ESML(limit)}${getHelpHTML(helpId, "desc-evidence", item)}</div>`;
}

function getTableHTML(rows) {
    return `
        <table>
          <caption>Smoke evidence</caption>
          <thead><tr><th scope="col">Parameter</th><th scope="col" class="evidence-num">Value</th><th scope="col">Threshold</th><th scope="col">Remark</th></tr></thead>
          <tbody>${rows.map((c, i) => `
            <tr${c.startsGroup ? ` class="evidence-group"` : ""}>${getSpanCell(rows, i, r => r.item, "th", `scope="row"`, ESML(c.item))}${getSpanCell(rows, i, r => `${r.item} ${r.value}`, "td", `class="evidence-num"`, `<b>${ESML(c.value)}</b>`)}<td class="evidence-limit">${getLimitHTML(c)}</td>${getRemarkCell(c)}</tr>`).join("")}
          </tbody>
        </table>
        <p class="evidence-muted">Hours are counted over the local day of the site.</p>`;
}

// Rows with the same parameter must be next to each other: their cells are merged. startsGroup: a thick line above the row
function getOzoneRows(p) {
    const [hms, pmCrit, pmQuant, smo, smo975] = getEvidenceChecks(p);
    return [
        getFlagCheck(p, "smoke", "Smoke", "smoke day"),
        hms,
        pmCrit,
        getDayValue(p, "pm25-obs", 35, "24-hr standard"),
        pmQuant,
        { ...getDayValue(p, "mda8-obs", 70), startsGroup: true },
        smo,
        smo975
    ];
}

function getPmRows(p) {
    return [
        getFlagCheck(p, "smoke_m0p5m", "Smoke", "smoke day, m0p5m"),
        getFlagCheck(p, "smoke_m1p0m", "Smoke", "smoke day, m1p0m"),
        getHmsCheck(p),
        getPmCritCheck(p, "pm25-crit-m0p5m"),
        getPmCritCheck(p, "pm25-crit-m1p0m"),
        getDayValue(p, "pm25-obs", 35, "24-hr standard"),
        getPmQuantCheck(p)
    ];
}

/**
 * The table is shown at once, and the hourly rows are filled in when their values arrive
 */
function showEvidenceTable(workspace, rows, p, [lng, lat]) {
    const id = requestId;
    const timeZone = getSiteTimezone(lng, lat, p["state"]);
    const results = HOURLY_ROWS.map(() => undefined);
    const render = () => {
        workspace.querySelector(".evidence-table").innerHTML = getTableHTML([...rows, ...HOURLY_ROWS.map((row, i) => ({ ...row.getCheck(results[i]), startsGroup: i === 0 }))]);
    };
    render();
    HOURLY_ROWS.forEach(async (row, i) => {
        results[i] = await row.load(p["date"], lng, lat, timeZone);
        if (id === requestId) render(); // Not if the workspace was closed or shows another site
    });
}

/**
 * The workspace as it is on the screen: dataset and site, then the table
 */
function exportEvidence(workspace, filename) {
    // Without the marks of the screen. Excel would read a cell that starts with "=" as a formula
    const getText = (el) => (el?.textContent || "").trim().replace(/^[✓–=]\s*/, "");
    const rows = [...workspace.querySelectorAll(".evidence-info dt")]
        .map(dt => ({ parameter: getText(dt), value: getText(dt.nextElementSibling) }));
    let parameter, value; // Merged cells: repeated in every row of the file
    workspace.querySelectorAll("tbody tr").forEach(tr => {
        parameter = tr.querySelector("th") || parameter;
        value = tr.querySelector(".evidence-num") || value;
        rows.push({ parameter: getText(parameter), value: getText(value), threshold: getText(tr.querySelector(".evidence-limit")), remark: getText(tr.lastElementChild) });
    });
    downloadFile(filename, convertToCSV(rows, ["parameter", "value", "threshold", "remark"]));
}

const FOOT_HTML = `<p class="evidence-foot">This is a proposal for review. The state decides what to submit, and EPA decides whether to approve it.</p>`;

function getHeadHTML(titleId, title) {
    return `
      <div class="evidence-head">
        <h2 id="${titleId}">${ESML(title)}</h2>
        <button type="button" class="ui-btn-close action-close-evidence" aria-label="Close" autofocus>
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>`;
}

/**
 * Opened with show(), not showModal(): the map stays usable, and login and menus (z-index) stay above
 */
function getDialog(id) {
    let dialog = document.getElementById(id);
    if (!dialog) {
        dialog = document.createElement("dialog");
        dialog.id = id;
        dialog.setAttribute("aria-labelledby", `${id}Title`);
        dialog.onkeydown = (e) => { // Only a modal dialog has this built in
            if (e.key !== "Escape") return;
            const helpClose = document.getElementById("DrawerHelpClose");
            if (helpClose) helpClose.click();
            else closeEvidenceCard();
        };
        document.body.appendChild(dialog);
    }
    return dialog;
}

function showSiteCard(bodyHTML) {
    const card = getDialog(CARD_ID);
    card.innerHTML = `${getHeadHTML(`${CARD_ID}Title`, "EED diagnosis")}
      <div class="evidence-body" aria-live="polite">${bodyHTML}</div>${FOOT_HTML}`;
    card.scrollTop = 0;
    if (!card.open) card.show();
    return card;
}

function closeEvidenceCard() {
    requestId++;
    document.getElementById(CARD_ID)?.close();
    document.getElementById(WORKSPACE_ID)?.close();
}

/**
 * The nearest site of the dataset (null: the list could not be loaded)
 */
async function findNearestSite(pollutant, lngLat) {
    const { list } = POLLUTANTS[pollutant];
    const data = siteLists[list] || await fetchGeoJSON(`/aqs_list_${list}.geojson.gz`);
    if (data) siteLists[list] = data;
    let nearest = null;
    (data?.features || []).forEach(f => {
        if (f.geometry?.type !== "Point") return;
        const km = lngLat.distanceTo(new window.maplibregl.LngLat(...f.geometry.coordinates)) / 1000;
        if (!nearest || km < nearest.km) nearest = { p: f.properties, coords: f.geometry.coordinates, km };
    });
    return nearest;
}

function getSiteRow(pollutant) {
    const { label } = POLLUTANTS[pollutant];
    const site = nearestSites[pollutant];
    if (!site) return `<tr><th scope="row">${label}</th><td colspan="2">Could not load the site list. Please try again.</td></tr>`;
    return `<tr><th scope="row">${label}</th>
          <td><b>${ESML(site.p["site_name"] || "NA")}</b><br>
            AQS ${ESML(site.p["AQS"])}<br>
            ${ESML(site.p["state"] || "NA")}<br>
            Distance from this location: ${site.km.toFixed(1)} km</td>
          <td><button type="button" class="evidence-btn action-eed-map" data-pollutant="${pollutant}" aria-label="Show the ${label} site on the map">Map</button></td></tr>`;
}

async function openSiteCard(rawLngLat) {
    const lngLat = new window.maplibregl.LngLat(rawLngLat.lng, rawLngLat.lat).wrap();
    const date = currentDate();
    const id = ++requestId;
    const selectedHTML = `<p>Selected date: <b>${ESML(date)}</b><br>Selected location: <b>${lngLat.lat.toFixed(3)}, ${lngLat.lng.toFixed(3)}</b></p>`;
    const card = showSiteCard(`${selectedHTML}<p>Loading…</p>`);

    const [ozone, pm25] = await Promise.all([findNearestSite("ozone", lngLat), findNearestSite("pm25", lngLat)]);
    if (id !== requestId) return;
    nearestSites = { ozone, pm25 };

    card.querySelector(".evidence-body").innerHTML = `${selectedHTML}
        <table>
          <thead><tr><th scope="col">Monitors</th><th scope="col">Nearest</th><th scope="col">Location</th></tr></thead>
          <tbody>${getSiteRow("ozone")}${getSiteRow("pm25")}</tbody>
        </table>
        <p class="evidence-muted">Map shows the site with UW GAM-v2 (O3) or UW Smoke PM2.5 data. Then choose “EED diagnosis” in its popup.</p>
        <p class="evidence-muted evidence-caveat"><b>Caveat:</b> The nearest site is chosen by location only. It may have no data on ${ESML(date)}.</p>`;

    logUserAction("view", {
        dataset: "eed_diagnosis",
        layer: "nearest_sites",
        filename: `lon:${lngLat.lng.toFixed(3)}_lat:${lngLat.lat.toFixed(3)}`,
        date
    });
}

/**
 * Turns on the dataset of the pollutant. Uses the same controls as the user, so the legend and saved settings follow
 */
function turnOnDataset(pollutant, dataset, sourceKey) {
    const select = document.getElementById("MapDataSelect");
    const isOn = [...document.querySelectorAll("input[type=checkbox][id^='layer-']:checked")]
        .some(cb => DATA_IMPORT_METHOD[`${cb.id.replace("layer-", "")}-${dataset}`]?.source === sourceKey);

    if (select && select.value !== dataset) {
        select.value = dataset;
        select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const checkbox = document.getElementById(`layer-${POLLUTANTS[pollutant].layer}`);
    if (!isOn && checkbox) {
        checkbox.checked = true;
        checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    }
}

async function showSiteOnMap(pollutant, button) {
    const site = nearestSites[pollutant];
    if (!site) return;
    if (!auth.currentUser) {
        showAuthOverlay();
        return;
    }
    const { dataset: published, idField, dataName } = POLLUTANTS[pollutant];
    const date = currentDate();
    const dataset = Number(date.slice(0, 4)) >= 2025 ? `${published}-pred` : published;
    const sourceKey = DATASET_SOURCE_MAP[dataset];
    const id = ++requestId;

    button.disabled = true;
    button.textContent = "Loading…";
    clearHighlight(); // An open popup of another dataset would be refreshed with the wrong data
    turnOnDataset(pollutant, dataset, sourceKey);

    // The loader sets both when it is done. After an error the data is null, and the loader shows the message
    const isDone = () => loadedSources[sourceKey] === date && loadedGeoJSON[sourceKey] !== undefined;
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    while (!isDone() && Date.now() < deadline && id === requestId) await new Promise(resolve => setTimeout(resolve, 100));
    if (id !== requestId) return;
    button.disabled = false;
    button.textContent = "Map";

    const feature = loadedGeoJSON[sourceKey]?.features?.find(f => f.properties?.[idField] === site.p["AQS"]);
    if (feature) {
        closeEvidenceCard();
        highlightLocation(feature.geometry.coordinates, feature.properties, sourceKey, 10);
        return;
    }
    highlightLocation(site.coords, null, null, 10); // Only the pin
    if (loadedGeoJSON[sourceKey]?.features || !isDone()) {
        showErrorToast(isDone()
            ? `${ESML(site.p["site_name"] || site.p["AQS"])} has no ${dataName} data on ${ESML(date)}.`
            : "The data is taking too long to load. Please try again.");
    }
}

/**
 * Evidence on the left half of the map. The right half stays a map until the user asks for the AI analysis (not built yet)
 */
function openWorkspace(aqs, sourceKey) {
    const isPm = sourceKey.startsWith("pm_cbsa");
    const idField = POLLUTANTS[isPm ? "pm25" : "ozone"].idField;
    const feature = loadedGeoJSON[sourceKey]?.features?.find(f => f.properties?.[idField] === aqs);
    if (!feature) return;
    const p = feature.properties;
    closeEvidenceCard();

    const descGroup = isPm ? "desc-published-pm-cbsa" : "desc-published-gam-v2";
    const workspace = getDialog(WORKSPACE_ID);
    workspace.innerHTML = `${getHeadHTML(`${WORKSPACE_ID}Title`, `EED diagnosis for ${isPm ? "PM2.5" : "O3"}`)}
      <div class="evidence-body">
        <div class="evidence-top">${getInfoHTML(p, sourceKey.replaceAll("_", "-"), descGroup)}</div>
        <hr>
        <div class="evidence-table" aria-live="polite"></div>
      </div>${FOOT_HTML}`;
    showEvidenceTable(workspace, isPm ? getPmRows(p) : getOzoneRows(p), p, feature.geometry.coordinates);
    workspace.querySelector(".evidence-top").appendChild(createExportButton({
        onClick: () => {
            const filename = `smoke_evidence_${sourceKey}_${aqs}_${p["date"]}.csv`;
            exportEvidence(workspace, filename);
            logUserAction("download", { dataset: sourceKey, layer: "evidence_review", date: p["date"], filename });
        }
    }));
    workspace.show();

    // Keep the site in the middle of the visible half
    const mapWidth = map.getContainer().clientWidth;
    if (workspace.offsetWidth < mapWidth) {
        map.panBy([map.project(feature.geometry.coordinates).x - (workspace.offsetWidth + mapWidth) / 2, 0]);
    }

    logUserAction("view", { dataset: sourceKey, layer: "evidence_review", aqs, state: p["state"] || "", date: p["date"] });
}

map?.on("contextmenu", (e) => { pendingLngLat = e.lngLat; });
// A site clicked on the map opens its popup in the place of the card or workspace (after all click handlers have run)
map?.on("click", () => setTimeout(() => {
    if (state.tooltipLocked && document.querySelector(`:is(#${CARD_ID}, #${WORKSPACE_ID})[open]`)) closeEvidenceCard();
}, 0));

document.addEventListener("click", (e) => {
    const target = e.target;
    if (!target.closest) return;
    const mapBtn = target.closest(".action-eed-map");
    const reviewBtn = target.closest(".action-review-evidence");
    const helpBtn = target.closest(".action-evidence-help");

    if (helpBtn) {
        showHelpModal(helpBtn.dataset.desc, helpBtn.dataset.group);
    } else if (target.closest(".action-close-evidence")) {
        closeEvidenceCard();
    } else if (mapBtn) {
        showSiteOnMap(mapBtn.dataset.pollutant, mapBtn);
    } else if (reviewBtn) {
        if (!auth.currentUser) showAuthOverlay(); // Logged out while the popup was open
        else openWorkspace(reviewBtn.dataset.aqs, reviewBtn.dataset.source);
    } else if (target.closest(`#${BUTTON_ID}`)) {
        const menu = document.getElementById("MapPostContextMenu");
        if (menu) menu.style.display = "none";
        if (!auth.currentUser) showAuthOverlay();
        else if (pendingLngLat) openSiteCard(pendingLngLat);
    }
});

document.addEventListener("smokelyzeAuthChanged", (e) => updateAuthButton(BUTTON_ID, e.detail?.user, "EED diagnosis"));
document.addEventListener("smokelyze-reset-evidence", closeEvidenceCard);

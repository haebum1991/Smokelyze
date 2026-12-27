
import { map } from "./layers-state.js";
import { highlightLocation } from "./utils.js";
import { loadedGeoJSON, activeSources, loadedSources } from "./loader.js";
import {
    setStatsDrawer, setDescDrawer, setNewsDrawer, setMapPostDrawer,
    setLegendDrawer, setHysplitDrawer, setAccordionCollapsed
} from "./ui-toggles.js";
import { getMapCaptureDataUrl } from "./map-capture.js";
import { metricsMap, modelStatsCache } from "./loader-state.js";
import { LAYER_TEMPLATES, DATASET_SOURCE_MAP, ExcludeLayerGroups } from "./layers-def.js";

// Tools that read map data, and tools that make the map load new data
export const MAP_READ_TOOLS = ["extract_summary_aqs", "extract_summary_state", "get_enhanced_region_context", "capture_map_screen"];
const MAP_CHANGE_TOOLS = ["change_date", "change_hour", "change_dataset", "change_layer", "clear_all_layers", "reset_map", "move_to_location"];

const MAP_SETTLE_MS = 800;      // Longer than the date picker (500 ms) and layer (300 ms) debounce
const MAP_WAIT_MAX_MS = 20000;
let lastMapChange = 0;

// Date/layer changes load data in the background: wait, or the AI reads the previous date's values
async function waitForMapData() {
    const deadline = Date.now() + MAP_WAIT_MAX_MS;
    while (lastMapChange && Date.now() < deadline) {
        const loading = document.getElementById("MapLoadingOverlay")?.style.display === "flex";
        if (!loading && Date.now() - lastMapChange >= MAP_SETTLE_MS) lastMapChange = 0;
        else await new Promise(resolve => setTimeout(resolve, 100));
    }
    return !lastMapChange;
}

// Same field, different spelling: "PM25" / "PM2.5" / "pm25(ug/m3)", "layer-smo" / "SMO"
const normalizeField = (name) => String(name).toLowerCase()
    .replace(/^layer-/, "").replace(/\(.*?\)/g, "").replace(/[^a-z0-9]/g, "");

// State table values are averages (12.3) or counts as text ("3 / 25" = 3 of 25 sites)
const isStatValue = (v) => (typeof v === "number" && !isNaN(v)) || (typeof v === "string" && /^[\d.]+ \/ \d+$/.test(v));

// The state table can keep values of a previous date: use model fields only if their source is loaded now
function isCurrentStat(key) {
    const statsSources = [...ExcludeLayerGroups.restrictedSources, ...ExcludeLayerGroups.publicStatsSources];
    const sources = LAYER_TEMPLATES.filter(t => t.id === key).flatMap(t => t.datasets || [])
        .map(ds => DATASET_SOURCE_MAP[ds]).filter(s => statsSources.includes(s));
    return sources.length === 0 || sources.some(s => modelStatsCache[s]);
}

export async function handleAiToolCall(functionName, args) {
    let resultMessage = "";

    try {
        // A pin shows the values of the loaded date: let a pending date/layer change finish first
        if (functionName === "move_to_location") await waitForMapData();
        if (MAP_CHANGE_TOOLS.includes(functionName)) lastMapChange = Date.now();
        if (MAP_READ_TOOLS.includes(functionName) && !(await waitForMapData())) {
            return "[System Error] The map data is still loading. Do NOT report any values. Tell the user to try again in a moment.";
        }

        switch (functionName) {
            case "query_bigquery":
                // This tool is executed on the Cloud Run backend. 
                // We simply return a success indicator to let the frontend loop continue.
                return "[System] Data fetched successfully from BigQuery backend.";

            case "change_date":
                const targetDate = args?.date;
                const datePicker = document.getElementById("datePicker");
                if (datePicker && targetDate) {
                    datePicker.value = targetDate;
                    datePicker.dispatchEvent(new Event("change", { bubbles: true }));
                    resultMessage = `[System] Changed date to ${targetDate}.`;
                } else {
                    resultMessage = "[System Error] Could not find the date picker element on the screen.";
                }
                break;

            case "change_hour":
                const targetHour = args?.hour; // Expecting UTC hour ("00" to "23")
                const timePicker = document.getElementById("timePicker");
                if (timePicker && targetHour !== undefined && targetHour !== null && targetHour !== "") {
                    const rawUtcHour = parseInt(targetHour, 10);
                    if (!isNaN(rawUtcHour)) {
                        // Calculate Local Hour matching the target UTC hour for the currently selected date
                        const dateStr = document.getElementById("datePicker")?.value || new Date().toISOString().split("T")[0];
                        const [y, m, d] = dateStr.split("-").map(Number);
                        const utcDate = new Date(Date.UTC(y, m - 1, d, rawUtcHour, 0, 0));
                        const localHour = utcDate.getHours();
                        const hourVal = String(localHour).padStart(2, "0");

                        timePicker.value = hourVal;
                        timePicker.dispatchEvent(new Event("change", { bubbles: true }));
                        resultMessage = `[System] Changed UI hour to local ${hourVal}:00 (matches ${String(rawUtcHour).padStart(2, "0")}:00 UTC).`;
                    }
                } else {
                    resultMessage = "[System Error] Could not find the time picker element on the screen.";
                }
                break;

            case "extract_summary_aqs":
                let rawSourceId = args?.sourceId || "gam_v2";

                // 1. First priority: Search in loadedGeoJSON (in-memory GeoJSON objects)
                let features = null;
                let resolvedSourceId = rawSourceId;

                const findInGeoJSON = (keys) => {
                    for (const key of keys) {
                        const data = loadedGeoJSON[key] || (loadedSources && loadedSources[key] ? loadedGeoJSON[loadedSources[key]] : null);
                        if (data && data.features && data.features.length > 0) {
                            return { features: data.features, id: key };
                        }
                    }
                    return null;
                };

                // Candidate source IDs to try
                const candidates = [
                    rawSourceId,
                    rawSourceId.replace(/-/g, "_"),
                    rawSourceId.replace(/_/g, "-"),
                    rawSourceId + "_pred",
                    rawSourceId.replace("_pred", ""),
                    ...(activeSources || []),
                    ...Object.keys(loadedGeoJSON || {})
                ];

                const geoMatch = findInGeoJSON(candidates);
                if (geoMatch) {
                    features = geoMatch.features;
                    resolvedSourceId = geoMatch.id;
                }

                // 2. Fallback: MapLibre Source check (e.g. HYSPLIT or direct source)
                if (!features && map) {
                    let source = map.getSource(rawSourceId) ||
                        map.getSource(rawSourceId.replace(/-/g, "_")) ||
                        map.getSource(rawSourceId.replace(/_/g, "-"));

                    if (source && source._data && source._data.features && source._data.features.length > 0) {
                        features = source._data.features;
                        resolvedSourceId = source.id;
                    } else if (map.getStyle()?.sources) {
                        const hysplitKeys = Object.keys(map.getStyle().sources).filter(id => id.startsWith("hysplit-src-traj-"));
                        if (hysplitKeys.length > 0) {
                            const hSrc = map.getSource(hysplitKeys[hysplitKeys.length - 1]);
                            if (hSrc && hSrc._data && hSrc._data.features) {
                                features = hSrc._data.features;
                                resolvedSourceId = "hysplit";
                            }
                        }
                    }
                }

                if (!features || features.length === 0) {
                    resultMessage = `[System Event] The requested source (${rawSourceId}) is not loaded on the map. Current Active Sources: [${(activeSources || []).join(", ")}]. Please ensure the layer is turned on.`;
                    break;
                }

                const sourceId = resolvedSourceId;
                const field = args.target_field || "SMO";
                const isDesc = args.sort_desc !== false; // default true
                const limit = args.limit || 10;

                const validFeatures = features.filter(f => {
                    let actualField = field;
                    if (!(field in f.properties)) {
                        const keys = Object.keys(f.properties);
                        const match = keys.find(k => normalizeField(k) === normalizeField(field));
                        if (match) actualField = match;
                        else if (field.toLowerCase() === "altitude") actualField = "height"; // Map altitude to height for HYSPLIT
                    }

                    const val = f.properties[actualField];
                    return typeof val === "number" && !isNaN(val) && val !== null;
                });

                let finalField = field;
                if (validFeatures.length > 0) {
                    const firstFeat = validFeatures[0].properties;
                    if (!(field in firstFeat)) {
                        const match = Object.keys(firstFeat).find(k => normalizeField(k) === normalizeField(field));
                        if (match) {
                            finalField = match;
                        } else if (field.toLowerCase() === "altitude" && "height" in firstFeat) {
                            finalField = "height";
                        }
                    }
                }

                if (validFeatures.length === 0) {
                    resultMessage = `[System Event] No valid data found for field "${field}" in source "${sourceId}". (Available fields: ${features.length > 0 ? Object.keys(features[0].properties).slice(0, 40).join(", ") : "None"})`;
                    break;
                }

                validFeatures.sort((a, b) => {
                    const diff = a.properties[finalField] - b.properties[finalField];
                    return isDesc ? -diff : diff;
                });

                // Calculate generic aggregates (count > 0, sum, min, max)
                const positiveCount = validFeatures.filter(f => f.properties[finalField] > 0 || f.properties[finalField] === true).length;
                const topFeatures = validFeatures.slice(0, Math.min(limit, 20)); // Max 20 to protect tokens

                const firstVal = validFeatures[0].properties[finalField];
                const lastVal = validFeatures[validFeatures.length - 1].properties[finalField];
                const mean = validFeatures.reduce((sum, f) => sum + f.properties[finalField], 0) / validFeatures.length;

                // Tell the AI when another source answered instead of the requested one
                const sameSource = normalizeField(sourceId).replace(/pred$/, "") === normalizeField(rawSourceId).replace(/pred$/, "");
                const sourceNote = sameSource ? "" : `[Warning: "${rawSourceId}" is not loaded. These values are from "${sourceId}" instead. Tell the user.] `;

                let resultText = `${sourceNote}[Data Extraction Success: ${sourceId} / Data date: ${loadedSources?.[sourceId] || "unknown"} / Field: "${finalField}"] Total: ${validFeatures.length} sites, Positive Count (>0): ${positiveCount}, Mean: ${mean.toFixed(2)}, Max: ${isDesc ? firstVal : lastVal}, Min: ${isDesc ? lastVal : firstVal} | Showing ${isDesc ? "highest" : "lowest"} ${topFeatures.length}:
`;

                topFeatures.forEach((f, idx) => {
                    // Points only: polygons have nested coordinate lists here
                    const coords = f.geometry?.type === "Point" ? f.geometry.coordinates : [];
                    const lat = coords[1] ?? "unknown";
                    const lon = coords[0] ?? "unknown";
                    const locationLabel = f.properties["Site_ID"] || f.properties["name"] || `(${lat}, ${lon})`;

                    // [Smart & Robust Filtering] Keep identifiers (case-insensitive) and all scientific values
                    const cleanProps = {};
                    const commonIdKeys = ["state", "site_name", "AQS", "AQS_O3", "AQS_PM"];
                    const actualKeys = Object.keys(f.properties);

                    // 1. Identify and keep all ID/Name/State fields regardless of case
                    commonIdKeys.forEach(targetKey => {
                        const match = actualKeys.find(k => k.toLowerCase() === targetKey);
                        if (match) {
                            cleanProps[match] = f.properties[match];
                        }
                    });

                    // 2. Keep all numeric scientific values to prevent Metadata Panel from showing NA
                    for (const [key, val] of Object.entries(f.properties)) {
                        if (typeof val === "number") {
                            cleanProps[key] = Number(val.toFixed(4));
                        } else if (!cleanProps[key] && val !== null) {
                            // Keep other non-numeric info if not already captured
                            cleanProps[key] = (typeof val === "string" && val.length > 50) ? val.substring(0, 50) + "..." : val;
                        }
                    }

                    resultText += `${idx + 1}. Site: ${locationLabel} | Coords: [${lat}, ${lon}] | Data: ${JSON.stringify(cleanProps)}
`;
                });

                resultMessage = `Extracted ${sourceId} data follows. Analyze this data like a professional and provide insights to the user. You can also use "move_to_location" to fly to these sites:` + resultText;
                break;

            case "move_to_location":
                const targetLat = args?.lat;
                const targetLon = args?.lon;
                let rawSrcId = args?.sourceId || "";
                let props = args?.properties || {};

                // Helper to normalize data source names for layers-tooltip.js
                const normalizeSrcId = (s) => {
                    if (!s) return "";
                    const lower = String(s).toLowerCase().replace(/-/g, "_");
                    if (lower.includes("fire") || lower.includes("hms_fire")) return "fire";
                    if (lower.includes("smoke") || lower.includes("hms_smoke")) return "smoke";
                    if (lower.includes("burn")) return "burn";
                    if (lower.includes("hourly") || lower.includes("airnow_hourly")) return "airnow_hourly";
                    if (lower.includes("airnow") || lower.includes("airnow_daily") || lower.includes("airnow_date")) return "airnow_daily";
                    if (lower.includes("gam_v2_pred")) return "gam_v2_pred";
                    if (lower.includes("gam_v2")) return "gam_v2";
                    if (lower.includes("gam_v1")) return "gam_v1";
                    if (lower.includes("pm_cbsa_pred")) return "pm_cbsa_pred";
                    if (lower.includes("pm_cbsa")) return "pm_cbsa";
                    if (lower.includes("ember")) return "epa_ember";
                    if (lower.includes("hysplit")) return "hysplit";
                    if (lower.includes("news")) return "wildfire_news";
                    if (lower.includes("peri")) return "wildfire_peri";
                    if (lower.includes("inci")) return "wildfire_inci";
                    return lower;
                };

                let actualSrcId = normalizeSrcId(rawSrcId);
                // "smoke" is the HMS plume layer. A site (AQS) belongs to a monitor dataset, e.g. "smoke_pm25": find it on the map
                if (actualSrcId === "smoke" && (props.AQS || props.AQS_O3 || props.AQS_PM)) actualSrcId = "";

                // [Heuristic] If properties look like HYSPLIT, News, Incident, or Fire, prioritize them
                if (props.height !== undefined || props.pressure !== undefined || props.date2 !== undefined) {
                    actualSrcId = "hysplit";
                } else if (props.link || props.published) {
                    actualSrcId = "wildfire_news";
                } else if (props.IncidentName || props.UniqueFireIdentifier || props.poly_IncidentName) {
                    actualSrcId = props.poly_IncidentName ? "wildfire_peri" : "wildfire_inci";
                } else if (props.fireCount || props.FRP) {
                    actualSrcId = "fire";
                }

                if (targetLat && targetLon) {
                    let foundMetadata = null;
                    let siteCoords = null;       // Position from the map data, if the site was found by ID
                    let isMapDataFirst = false;  // Same site, dataset, and date: map values win over AI values

                    // Search loadedGeoJSON for full properties — prioritize ACTIVE sources
                    if (loadedGeoJSON) {
                        const EPSILON = 0.0001; // ~11m
                        const targetUtcDate = props.date || document.getElementById("datePicker")?.value;

                        const findMatch = (sourceList) => {
                            for (const srcId of sourceList) {
                                const data = loadedGeoJSON[srcId] || (loadedSources && loadedSources[srcId] ? loadedGeoJSON[loadedSources[srcId]] : null);
                                if (!data || !data.features) continue;

                                // 1. ID/Name match (Best & most accurate)
                                const idKeys = [
                                    "AQS",
                                    "AQS_O3",
                                    "AQS_PM",
                                    "site_name",
                                    "poly_IncidentName",
                                    "IncidentName",
                                    "attr_UniqueFireIdentifier",
                                    "UniqueFireIdentifier",
                                    "poly_IRWINID",
                                    "IrwinID"
                                ];
                                for (const key of idKeys) {
                                    if (props[key]) {
                                        const matches = data.features.filter(f => {
                                            if (String(f.properties[key]) !== String(props[key])) return false;
                                            if (targetUtcDate && f.properties.date && String(f.properties.date) !== String(targetUtcDate)) return false;
                                            return true;
                                        });
                                        const match = matches[0];
                                        if (match) {
                                            // Exactly one point: trust its position over the AI's. (AQS_PM of an ozone site is a nearby monitor, not the site itself)
                                            const isSameSite = matches.length === 1 && match.geometry?.type === "Point" && !(key === "AQS_PM" && match.properties.AQS_O3);
                                            return { props: match.properties, srcId: srcId, siteCoords: isSameSite ? match.geometry.coordinates : null };
                                        }
                                    }
                                }

                                // 2. Coordinate fallback
                                const match = data.features.find(f => {
                                    const c = f.geometry?.coordinates;
                                    return c && Math.abs(c[0] - targetLon) < EPSILON && Math.abs(c[1] - targetLat) < EPSILON;
                                });

                                if (match) {
                                    const matchDate = match.properties?.date;
                                    if (targetUtcDate && matchDate && String(matchDate) !== String(targetUtcDate)) continue;
                                    return { props: match.properties, srcId: srcId };
                                }
                            }
                            return null;
                        };

                        const matchResult = findMatch(activeSources || []) || findMatch(Object.keys(loadedGeoJSON));
                        if (matchResult) {
                            foundMetadata = matchResult.props;
                            console.log("[AI-API Sync] Found Map Highlight Metadata:", foundMetadata);

                            if (!actualSrcId || actualSrcId === "") {
                                actualSrcId = normalizeSrcId(matchResult.srcId);
                            }

                            siteCoords = matchResult.siteCoords || null;
                            isMapDataFirst = Boolean(siteCoords && foundMetadata.date && normalizeSrcId(matchResult.srcId) === actualSrcId);
                        }
                    }

                    // Fallback to currently selected UI dataset if source ID is still undetermined
                    if (!actualSrcId || actualSrcId === "") {
                        const activeUiDataset = document.getElementById("MapDataSelect")?.value;
                        actualSrcId = normalizeSrcId(activeUiDataset) || "gam_v2";
                    }

                    // Merge: map data wins for the same site, dataset, and date. Otherwise AI-provided data overrides
                    const finalProps = isMapDataFirst ? { ...props, ...foundMetadata } : { ...foundMetadata, ...props };
                    const [pinLon, pinLat] = siteCoords || [targetLon, targetLat];

                    // Hourly AirNow Normalization: Map DB columns (MDA8O3_Txx, PM25_Txx, NO2_Txx) to tooltip keys
                    if (actualSrcId === "airnow_hourly" || actualSrcId.includes("hourly")) {
                        // 1. Determine target hour string (from AI props or current UI timePicker)
                        let hourStr = null;
                        const matchedPropKey = Object.keys(props).find(k => k.includes("_T"));
                        if (matchedPropKey) {
                            const m = matchedPropKey.match(/_T(\d+)/);
                            if (m) hourStr = m[1];
                        }

                        if (!hourStr) {
                            const timePicker = document.getElementById("timePicker");
                            const localHour = timePicker ? parseInt(timePicker.value, 10) : new Date().getHours();
                            const dateStr = document.getElementById("datePicker")?.value || new Date().toISOString().split("T")[0];
                            const [y, m, d] = dateStr.split("-").map(Number);
                            const localDate = new Date(y, m - 1, d, localHour);
                            hourStr = String(localDate.getUTCHours()).padStart(2, "0");
                        }

                        // 2. Uniform mapping for all 3 pollutants (Prioritize direct BigQuery props)
                        const mappings = [
                            { dbKey: `MDA8O3_T${hourStr}`, tooltipKey: "ozone(ppb)" },
                            { dbKey: `PM25_T${hourStr}`,   tooltipKey: "pm25(ug/m3)" },
                            { dbKey: `NO2_T${hourStr}`,    tooltipKey: "no2(ppb)" }
                        ];

                        mappings.forEach(({ dbKey, tooltipKey }) => {
                            const val = (props[dbKey] !== undefined && props[dbKey] !== null) ? props[dbKey] : finalProps[dbKey];
                            if (val !== undefined && val !== null) {
                                finalProps[tooltipKey] = val;
                            }
                        });

                        // 3. Format timestamp string (UTC)
                        const utcDateStr = props.date || finalProps.date || document.getElementById("datePicker")?.value || "";
                        finalProps["current_hour_str"] = `${utcDateStr} ${hourStr}:00 UTC`;

                        // 4. Auto-sync UI DatePicker and TimePicker (Convert UTC DateTime -> Local DateTime)
                        let localDateStr = utcDateStr;
                        let localHourStr = null;

                        if (utcDateStr && hourStr) {
                            const rawUtcHour = parseInt(hourStr, 10);
                            if (!isNaN(rawUtcHour)) {
                                const [y, m, d] = utcDateStr.split("-").map(Number);
                                const utcObj = new Date(Date.UTC(y, m - 1, d, rawUtcHour, 0, 0));
                                localDateStr = `${utcObj.getFullYear()}-${String(utcObj.getMonth() + 1).padStart(2, "0")}-${String(utcObj.getDate()).padStart(2, "0")}`;
                                localHourStr = String(utcObj.getHours()).padStart(2, "0");
                            }
                        }

                        const datePicker = document.getElementById("datePicker");
                        if (datePicker && localDateStr && datePicker.value !== localDateStr) {
                            datePicker.value = localDateStr;
                            datePicker.dispatchEvent(new Event("change", { bubbles: true }));
                        }

                        const timePicker = document.getElementById("timePicker");
                        if (timePicker && localHourStr && timePicker.value !== localHourStr) {
                            timePicker.value = localHourStr;
                            timePicker.dispatchEvent(new Event("change", { bubbles: true }));
                        }
                    } else if (props.date) {
                        const datePicker = document.getElementById("datePicker");
                        if (datePicker && datePicker.value !== props.date) {
                            datePicker.value = props.date;
                            datePicker.dispatchEvent(new Event("change", { bubbles: true }));
                        }
                    }

                    console.log("[AI-API Sync] Final Properties for Tooltip:", { finalProps, actualSrcId });

                    highlightLocation([pinLon, pinLat], finalProps, actualSrcId);
                    resultMessage = `[System] Moved map to [lat: ${pinLat}, lon: ${pinLon}] and highlighted (${actualSrcId}) using ${foundMetadata ? "full GeoJSON metadata" : "AI-provided metadata"}.`;
                } else {
                    resultMessage = `[System Error] Missing lat or lon coordinates.`;
                }
                break;

            case "change_dataset":
                let targetDataset = args?.dataset_value;
                const dataSelect = document.getElementById("MapDataSelect");

                // [Date-Based Auto-Correction] AI가 2025+ 날짜에 구버전 모델을 선택하면 자동으로 pred 버전으로 교체,
                // 또는 2019-2024 날짜에 pred 버전을 선택하면 구버전(Published)으로 교체
                if (targetDataset && dataSelect) {
                    const dateInput = document.getElementById("datePicker");
                    const currentYear = dateInput ? parseInt(dateInput.value?.substring(0, 4)) : null;
                    if (currentYear) {
                        if (currentYear >= 2025) {
                            const predMap = { "gam-v2": "gam-v2-pred", "pm-cbsa": "pm-cbsa-pred" };
                            if (predMap[targetDataset]) {
                                console.log(`[AI Logic] Auto-corrected dataset from "${targetDataset}" to "${predMap[targetDataset]}" for ${currentYear}`);
                                targetDataset = predMap[targetDataset];
                            }
                        } else if (currentYear >= 2019 && currentYear <= 2024) {
                            const pubMap = { "gam-v2-pred": "gam-v2", "pm-cbsa-pred": "pm-cbsa" };
                            if (pubMap[targetDataset]) {
                                console.log(`[AI Logic] Auto-corrected dataset from "${targetDataset}" to "${pubMap[targetDataset]}" for ${currentYear}`);
                                targetDataset = pubMap[targetDataset];
                            }
                        }
                    }
                }

                if (dataSelect && targetDataset) {
                    const optionExists = Array.from(dataSelect.options).some(opt => opt.value === targetDataset);
                    if (optionExists) {
                        dataSelect.value = targetDataset;
                        dataSelect.dispatchEvent(new Event("change", { bubbles: true }));
                        resultMessage = `[System] Changed dataset to "${targetDataset}".`;
                    } else {
                        resultMessage = `[System Error] Unsupported dataset value: ${targetDataset}`;
                    }
                } else {
                    resultMessage = "[System Error] Could not find the dataset selector on the screen.";
                }
                break;

            case "change_layer":
                const rawLayerId = args?.layer_id;
                const turnOn = args?.turn_on;

                // Agnostic Lookup for checkbox ID
                const checkbox = document.getElementById(rawLayerId) ||
                    document.getElementById(rawLayerId.replace(/-/g, "_")) ||
                    document.getElementById(rawLayerId.replace(/_/g, "-"));

                if (checkbox) {
                    if (turnOn) {
                        // Mutually exclusive sibling sublayers for AirNow Hourly and Daily
                        const hourlySiblings = ["layer-airnow-hourly-pm25", "layer-airnow-hourly-ozone", "layer-airnow-hourly-no2"];
                        const dailySiblings = ["layer-airnow-daily-mda8", "layer-airnow-daily-pm25"];

                        let siblings = [];
                        if (hourlySiblings.includes(checkbox.id)) siblings = hourlySiblings;
                        else if (dailySiblings.includes(checkbox.id)) siblings = dailySiblings;

                        siblings.forEach(sId => {
                            if (sId !== checkbox.id) {
                                const sCb = document.getElementById(sId);
                                if (sCb && sCb.checked) {
                                    sCb.checked = false;
                                    sCb.dispatchEvent(new Event("change", { bubbles: true }));
                                }
                            }
                        });
                    }

                    if (checkbox.checked !== turnOn) {
                        checkbox.checked = turnOn;
                        checkbox.dispatchEvent(new Event("change", { bubbles: true }));
                        resultMessage = `[System] Layer "${checkbox.id}" turned ${turnOn ? "ON" : "OFF"}. Inform the user.`;
                    } else {
                        resultMessage = `[System] Layer "${checkbox.id}" is already ${turnOn ? "ON" : "OFF"}.`;
                    }
                } else {
                    resultMessage = `[System Error] Could not find layer checkbox with ID "${rawLayerId}". Verify the ID naming (hyphens/underscores).`;
                }
                break;

            case "clear_all_layers":
                document.querySelectorAll(".accordion-page input[type='checkbox']").forEach(cb => {

                    // Do not turn off Map Settings toggles
                    if (cb.id === "MapBtnStateShading" || cb.id === "MapBtnPointLayers" || cb.id === "MapBtnNaShading") return;
                    if (cb.checked && cb.parentElement.style.display !== "none") {
                        cb.checked = false;
                        cb.dispatchEvent(new Event("change", { bubbles: true }));
                    }
                });
                resultMessage = "[System] Successfully cleared all active layers. The map is now fresh.";
                break;

            case "reset_map":
                const resetBtn = document.getElementById("MapBtnReset");
                if (resetBtn) {
                    resetBtn.click();
                    resultMessage = "[System] Map has been reset to its initial state.";
                } else {
                    resultMessage = "[System Error] Could not find the Reset button on the screen.";
                }
                break;

            case "set_drawer_visibility": {
                const drawerId = args?.drawer_id;
                const visible = args?.visible !== false;

                if (drawerId === "layers") {
                    setAccordionCollapsed(!visible);
                    resultMessage = `[System] Layer Control Panel (Accordion) is now ${visible ? "OPEN" : "CLOSED"}.`;
                    break;
                }

                const drawerFns = {
                    "stats": setStatsDrawer,
                    "news": setNewsDrawer,
                    "desc": setDescDrawer,
                    "mappost": setMapPostDrawer,
                    "hysplit": setHysplitDrawer,
                    "legend": setLegendDrawer
                };

                const fn = drawerFns[drawerId];
                if (typeof fn === "function") {
                    fn(visible);
                    resultMessage = `[System] Drawer "${drawerId}" is now ${visible ? "OPEN" : "CLOSED"}. Inform the user.`;
                } else {
                    resultMessage = `[System Error] Could not find controller for drawer "${drawerId}".`;
                }
                break;
            }

            case "set_hysplit_visibility":
                const runId = args?.run_id || "all";
                const visible = args?.visible !== false; // default true
                if (typeof window.setHysplitVisibility === "function") {
                    window.setHysplitVisibility(runId, visible);
                    resultMessage = `[System] Successfully set HYSPLIT visibility (${runId}) to ${visible ? "ON" : "OFF"}.`;
                } else {
                    resultMessage = "[System Error] HYSPLIT visibility controller is not loaded.";
                }
                break;

            case "extract_summary_state":
                const targetField = args?.target_field || "SMO";
                const stats = typeof getRegionStats === "function" ? getRegionStats() : (window.regionStats || {});

                if (Object.keys(stats).length === 0) {
                    resultMessage = "[System Error] No summary data currently available. Please ensure a dataset is loaded first.";
                    break;
                }

                // The table is keyed by layer id ("smo"), the AI asks by field name ("SMO")
                const statKeys = [...new Set(Object.values(stats).flatMap(data => Object.keys(data || {})
                    .filter(k => isStatValue(data[k]))))].filter(isCurrentStat);
                const matchedKeys = statKeys.filter(k => [k, metricsMap[k]].some(name =>
                    typeof name === "string" && normalizeField(name) === normalizeField(targetField)));

                if (matchedKeys.length === 0) {
                    resultMessage = `[System Error] No valid data found for field "${targetField}" in the summary table. Available fields: ${statKeys.join(", ") || "None"}`;
                    break;
                }

                const totalIds = ["US", "US_conus", "Canada"];
                let summaryText = `[Summary Table Data / View Date: ${document.getElementById("datePicker")?.value || "unknown"}]
`;
                matchedKeys.forEach(key => {
                    const rows = Object.entries(stats)
                        .filter(([, data]) => isStatValue(data?.[key]))
                        .sort((a, b) => parseFloat(b[1][key]) - parseFloat(a[1][key]));
                    const format = ([id, data]) => `${id}: ${typeof data[key] === "number" ? data[key].toFixed(2) : data[key]}`;
                    const isCount = rows.some(([, data]) => typeof data[key] === "string");
                    const totals = rows.filter(([id]) => totalIds.includes(id)).map(format);
                    const states = rows.filter(([id]) => !totalIds.includes(id)).map(format);
                    summaryText += `Field "${key}"${isCount ? " (sum / number of sites)" : ""}
Totals: ${totals.join(", ") || "None"}
States and provinces, high to low (${states.length}): ${states.join(", ")}
`;
                });

                resultMessage = summaryText + " [System Info] This data represents state-level aggregates. Use this for broad geographic analysis.";
                break;

            case "get_enhanced_region_context": {
                // [Global Multi-Source Data Extraction - MiroFish Framework]
                // 지도에 로드된 모든 과학적 데이터 소스(GAM, HYSPLIT, AirNow, Smoke 등)를 종합 수집하여 AI 전문가 그룹에 넘깁니다.
                const contextFields = ["mda8o3", "ozone", "pm25", "smo", "no2"]; // normalizeField() names
                let summaryParts = [];

                Object.entries(loadedGeoJSON).forEach(([id, data]) => {
                    const features = data?.features;
                    if (!features || features.length === 0) return;
                    if (id.startsWith("airnow_daily_")) return; // Raw hourly bundle, also stored as "airnow_hourly_..."

                    // HMS Smoke/Fire context: Provides spatial plume visualization
                    if (id === "smoke" || id === "fire") {
                        summaryParts.push(`${id.toUpperCase()}: Active spatial layers detected.`);
                        return;
                    }

                    // Numeric point data (GAM, PM2.5, AirNow): report each field separately (ozone and PM2.5 are not mixed)
                    const fields = Object.keys(features[0].properties || {}).filter(k => contextFields.includes(normalizeField(k)));
                    fields.forEach(field => {
                        const vals = features.map(f => f.properties?.[field]).filter(v => typeof v === "number" && !isNaN(v));
                        if (vals.length > 0) {
                            const avg = (vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1);
                            const max = vals.reduce((a, b) => Math.max(a, b)).toFixed(1);
                            summaryParts.push(`${id} ${field}(avg:${avg}, max:${max}, n:${vals.length})`);
                        }
                    });
                });

                let dataSummary = summaryParts.length > 0 ? summaryParts.join(" | ") : "No active scientific data sources in current viewport.";

                // AI에게는 수치적 맥락만 전달하며, 해석은 백엔드에 감춰진 비밀 전략 그룹이 수행합니다.
                resultMessage = `[Unified Region Context Data: ${dataSummary}] 
Please apply the specialized Strategic Inter-Sectoral Committee protocols to interpret this multi-source data for the user. Cross-validate between models (GAM) and real-time sensors (AirNow/HYSPLIT) if both are provided.`;
                break;
            }

            case "capture_map_screen": {
                try {
                    const imgUrl = await getMapCaptureDataUrl();
                    if (imgUrl) {
                        const base64 = imgUrl.split(",")[1];
                        resultMessage = {
                            result: "Map viewport captured successfully.",
                            inlineData: {
                                mimeType: "image/png",
                                data: base64
                            }
                        };
                    } else {
                        resultMessage = { error: "Map canvas capture returned empty data." };
                    }
                } catch (err) {
                    resultMessage = { error: `Failed to capture map: ${err.message}` };
                }
                break;
            }

            default:
                resultMessage = `[System Error] The requested function (${functionName}) is not yet supported.`;
        }
    } catch (e) {
        resultMessage = `[System Error] Error during function execution: ` + e.message;
    }

    return resultMessage;
}

